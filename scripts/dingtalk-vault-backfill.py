#!/usr/bin/env python3
"""钉钉消息 → vault 缺口回填（每天跑一次，保证停机期间的消息不丢）。

为什么需要：
  采集器每次只回看最近 3 小时。只要自动抓取停超过 3 小时，中间的消息就永久
  进不了知识库（2026-10-22…11-17 的 27 天空洞就是这么来的）。这个脚本用钉钉
  数据库（dingtalk_messages，回填服务每 6 小时同步一次）兜底：按“会话 × 天”
  找到 vault 里缺的消息，补进已有页面，或新建当天页面。

用法：
  python3 dingtalk-vault-backfill.py            # 预演
  python3 dingtalk-vault-backfill.py --apply    # 写入 + 提交 + 触发同步
  python3 dingtalk-vault-backfill.py --min-messages 3 --apply

设计约束：
  * 页面粒度与会话采集器一致：(Conversation-Id, Day) 一个页面。
  * 已有页面只追加缺的消息，不重写已有行，不改变 Scope/Window 等字段。
  * AI 代发（dws 自动回复）和撤回消息不收录：文本与监控留档比对，外加
    【自动回复】前缀。
  * 幂等：重复运行不会产生新页或重复行。
"""
import json, os, pathlib, re, subprocess, sys, datetime, collections

VAULT = pathlib.Path(os.environ.get('VAULT_DIR', str(pathlib.Path.home() / 'brain')))
DIR = VAULT / 'dingtalk message'
STATE = VAULT / '.workdash/dingtalk-monitor-state.json'
AUDIT = VAULT / '.workdash/dingtalk-monitor-audit.jsonl'
DB_CONTAINER = os.environ.get('DINGTALK_DB_CONTAINER', 'workdash-db')
SYNC_URL = os.environ.get('GBRAIN_SYNC_HOOK_URL', 'http://127.0.0.1:9103/sync')

APPLY = '--apply' in sys.argv
MIN = 1
if '--min-messages' in sys.argv:
    MIN = int(sys.argv[sys.argv.index('--min-messages') + 1])

LINE = re.compile(r'^- `([^`]+)` \*\*(.*?)\*\*：(.*)$')
FM = re.compile(r'^---\n(.*?)\n---\n(.*)$', re.S)


def dump_messages():
    sql = (
        "select json_agg(row_to_json(t)) from ("
        "select c.open_conversation_id as cid, c.title as title, c.type as ctype,"
        " to_char(m.created_at,'YYYY-MM-DD HH24:MI') as ts,"
        " to_char(m.created_at,'YYYY-MM-DD') as day,"
        " m.sender_name as sender, m.content as content, m.recalled as recalled"
        " from dingtalk_messages m join dingtalk_conversations c on c.id=m.conversation_id"
        ") t;"
    )
    out = subprocess.run(
        ['docker', 'exec', DB_CONTAINER, 'psql', '-U', 'workdash', '-d', 'workdash', '-tAc', sql],
        capture_output=True, text=True, timeout=600,
    )
    if out.returncode != 0:
        raise SystemExit(f"读取数据库失败: {out.stderr[:300]}")
    rows = json.loads(out.stdout.strip() or '[]')
    return rows or []


def ai_texts():
    out = set()
    try:
        st = json.loads(STATE.read_text(encoding='utf-8'))
        out |= {str(k).strip() for k in (st.get('sentEchoes') or {})}
    except Exception:
        pass
    try:
        for line in AUDIT.read_text(encoding='utf-8').splitlines():
            if not line.strip():
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            t = (d.get('replyText') or '').strip()
            if t:
                out.add(t)
    except Exception:
        pass
    return {re.sub(r'\s+', ' ', t) for t in out if t}


def norm(text):
    return re.sub(r'\s+', ' ', str(text or '')).strip()


def ts_of(line):
    """消息行的 时间戳；兼容历史脏行（发送者为空等）。"""
    m = LINE.match(line)
    return m.group(1) if m else ''


def is_ai(text, echoes):
    c = norm(text)
    if not c:
        return False
    if c.startswith('【自动回复】') or c.startswith('[自动回复]'):
        return True
    return c in echoes


def yq(v):
    s = str(v)
    if s == '' or re.search(r"[:#\[\]{}&*?|>'\"%@`]", s) or s.strip() != s:
        return "'" + s.replace("'", "''") + "'"
    return s


def display_title(title, cid):
    if (title or '').strip():
        return title
    import hashlib
    return '未命名会话-' + hashlib.md5(cid.encode()).hexdigest()[:4]


def fname(title, day):
    safe = re.sub(r'[/\\\x00-\x1f]', '-', title).strip().strip('.')
    safe = re.sub(r'\s+', ' ', safe)[:110]
    return f'钉钉 · {safe} · {day}.md'


def index_pages():
    """(cid, day) -> {path, text, fm, body}"""
    pages = {}
    for f in DIR.glob('*.md'):
        try:
            text = f.read_text(encoding='utf-8', errors='ignore')
        except OSError:
            continue
        m = FM.match(text)
        if not m:
            continue
        fm = m.group(1)
        c = re.search(r'^Conversation-Id:\s*(.*)$', fm, re.M)
        d = re.search(r"^Day:\s*'?([0-9-]+)'?$", fm, re.M)
        if not (c and d):
            continue
        pages[(c.group(1).strip(), d.group(1).strip())] = {'path': f, 'fm': fm, 'body': m.group(2)}
    return pages


def set_fm(fm, key, value):
    pat = re.compile(rf'^{re.escape(key)}:.*$', re.M)
    line = f'{key}: {value}'
    if pat.search(fm):
        return pat.sub(line, fm, count=1)
    return fm + '\n' + line


def rewrite(page, fm, body):
    page['path'].write_text(f'---\n{fm}\n---\n{body}', encoding='utf-8')


def main():
    rows = dump_messages()
    echoes = ai_texts()
    pages = index_pages()
    print(f"数据库消息 {len(rows)}｜已有页 {len(pages)}｜AI 文本库 {len(echoes)}", flush=True)

    groups = collections.defaultdict(list)
    ai_skip = recalled_skip = 0
    for r in rows:
        if r.get('recalled'):
            recalled_skip += 1
            continue
        if is_ai(r.get('content'), echoes):
            ai_skip += 1
            continue
        groups[(r['cid'], r['day'])].append(r)

    created = merged = added_lines = 0
    report = []
    for (cid, day), msgs in sorted(groups.items(), key=lambda kv: (kv[0][1], kv[0][0])):
        msgs.sort(key=lambda m: m['ts'])
        if msgs[0].get('ctype') == 'group':
            kind = '群聊'
        elif msgs[0].get('ctype') == 'single':
            kind = '单聊'
        else:
            kind = '会话'
        title_base = display_title(msgs[0].get('title'), cid)
        page = pages.get((cid, day))

        incoming = []
        for m in msgs:
            body = norm(m.get('content'))
            if not body:
                continue
            sender = (norm(m.get('sender')).replace('*', '').strip()) or 'Unknown'
            incoming.append((m['ts'], sender, body))

        if page is None:
            if len(incoming) < MIN:
                continue
            title = f'钉钉 · {title_base} · {day}'
            images = sum(b.count('![图片](media/') for _, _, b in incoming)
            unresolved = sum(b.count('mediaId=') for _, _, b in incoming)
            lines = [f'- `{ts}` **{sender}**：{body}' for ts, sender, body in incoming]
            fm = '\n'.join([
                'Type: source',
                f'title: {yq(title)}',
                'Source: dingtalk',
                f'Date: {yq(day)}',
                f'Conversation: {yq(title_base)}',
                f'Conversation-Id: {cid}',
                f'Chat: {kind}',
                f'Day: {yq(day)}',
                'Scope: 全天（数据库补齐）',
                'Window: 1d',
                f'Messages: {len(lines)}',
                f'Added: {len(lines)}',
                f'Images: {images}',
                f'First-Message: {yq(incoming[0][0])}',
                f'Last-Message: {yq(incoming[-1][0])}',
                f"Captured: '{datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')}'",
                'tags:',
                '  - dingtalk',
                'type: source',
            ])
            body = '\n'.join([
                f'# {title}',
                '',
                f'> 来源：钉钉数据库补齐｜{kind}：{title_base}｜范围：{day} 全天',
                f'> 本页 {len(lines)} 条消息，按时间顺序（本次新增 {len(lines)} 条'
                + (f'｜图片 {images} 张' if images else '')
                + (f'｜{unresolved} 张未取到' if unresolved else '')
                + '）',
                '',
                *lines,
                '',
            ])
            if APPLY:
                DIR.mkdir(parents=True, exist_ok=True)
                path = DIR / fname(title_base, day)
                if path.exists():
                    # 同名不同会话：加会话指纹，避免覆盖
                    path = DIR / fname(f'{title_base}-{cid[-6:].strip("=")}', day)
                path.write_text(f'---\n{fm}\n---\n{body}', encoding='utf-8')
            created += 1
            added_lines += len(lines)
            continue

        # 已有页面：只补缺的行
        existing = {}
        for line in page['body'].split('\n'):
            mm = LINE.match(line)
            if mm:
                sender = norm(mm.group(2))
                line_text = line
                if not sender.replace('*', '').strip():
                    sender = 'Unknown'
                    line_text = f'- `{mm.group(1)}` **{sender}**：{mm.group(3)}'
                key = (mm.group(1), sender, norm(mm.group(3)))
                existing.setdefault(key, line_text)
        added = 0
        all_lines = list(existing.values())
        for ts, sender, body in incoming:
            key = (ts, sender, body)
            if key in existing:
                continue
            existing[key] = f'- `{ts}` **{sender}**：{body}'
            all_lines.append(existing[key])
            added += 1
        if not added:
            continue
        all_lines.sort(key=ts_of)
        fm = page['fm']
        fm = set_fm(fm, 'Messages', len(all_lines))
        fm = set_fm(fm, 'Added', added)
        first = ts_of(all_lines[0]) if all_lines else ''
        last = ts_of(all_lines[-1]) if all_lines else ''
        fm = set_fm(fm, 'First-Message', yq(first))
        fm = set_fm(fm, 'Last-Message', yq(last))
        body = page['body']
        head, _, _rest = body.partition('\n\n- `')
        # 正文头两段（H1 + 引用）保留，消息块整体替换
        lines_start = body.find('\n- `')
        if lines_start >= 0:
            prefix = body[:lines_start]
        else:
            prefix = body.rstrip('\n')
        prefix = re.sub(r'本页 \d+ 条消息', f'本页 {len(all_lines)} 条消息', prefix)
        prefix = re.sub(r'本次新增 \d+ 条', f'本次新增 {added} 条', prefix)
        new_body = prefix.rstrip('\n') + '\n\n' + '\n'.join(all_lines) + '\n'
        if APPLY:
            rewrite(page, fm, new_body)
        merged += 1
        added_lines += added
        report.append((page['path'].name, added))

    print(f"新建页面 {created}｜补进已有页 {merged}｜新增消息行 {added_lines}｜"
          f"AI 跳过 {ai_skip}｜撤回跳过 {recalled_skip}", flush=True)
    for name, n in report[:8]:
        print(f"  +{n:3}  {name}")
    if not APPLY:
        print("预演结束，未写入。")
        return
    if created or merged:
        subprocess.run(['git', '-C', str(VAULT), 'add', '-A'], check=False, timeout=300)
        subprocess.run(
            ['git', '-C', str(VAULT), '-c', 'user.name=Zhang San',
             '-c', 'user.email=dev@example.com', 'commit', '-q', '-m',
             f'backfill: 钉钉数据库补齐（新建 {created} 页，补进 {merged} 页）'],
            check=False, timeout=300,
        )
        try:
            import urllib.request
            req = urllib.request.Request(SYNC_URL, data=b'{"reason":"dingtalk-backfill"}',
                                         headers={'Content-Type': 'application/json'})
            urllib.request.urlopen(req, timeout=5).read()
            print("已触发 gbrain 同步")
        except Exception as exc:
            print(f"触发同步失败（不影响写入）: {exc}")


if __name__ == '__main__':
    main()