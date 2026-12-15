function ModelsHub() {
  const [reg, setReg] = useState(null);
  const [slotsMeta, setSlotsMeta] = useState([]);
  const [cats, setCats] = useState([]);
  const [recipes, setRecipes] = useState([]);
  const [hermesTasks, setHermesTasks] = useState([]);
  const [hermesCats, setHermesCats] = useState([]);
  const [mounted, setMounted] = useState({ hermes: true, workdash: false });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    fetch('/api/control/models')
      .then((r) => r.json())
      .then((d) => {
        setReg(d.registry);
        setSlotsMeta(d.slots || []);
        setCats(d.categories || []);
        setRecipes(d.recipes || []);
        setHermesTasks(d.hermesTasks || []);
        setHermesCats(d.hermesCategories || []);
        if (d.targets) setMounted(d.targets);
      })
      .catch((e) => setResult({ error: String(e.message || e) }));
  }, []);

  if (!reg) return <div className="px-4 text-sm text-[var(--text-secondary)]">正在加载…</div>;

  const vars = reg.variables || {};
  const varIds = Object.keys(vars);
  const gbrain = reg.gbrain || {};
  const hermes = reg.hermes || {};

  function setVariable(id, patch) {
    setReg((r) => ({
      ...r,
      variables: { ...r.variables, [id]: { ...emptyVariable(), ...r.variables[id], ...patch } },
    }));
  }
  function removeVariable(id) {
    setReg((r) => {
      const variables = { ...r.variables };
      delete variables[id];
      const gb = {};
      for (const [k, v] of Object.entries(r.gbrain || {})) gb[k] = v.var === id ? { var: '' } : v;
      const h = {};
      for (const [k, v] of Object.entries(r.hermes || {})) h[k] = v.var === id ? { var: '' } : v;
      return { ...r, variables, gbrain: gb, hermes: h };
    });
  }
  function addVariable() {
    setReg((r) => {
      const variables = { ...r.variables };
      let n = 1;
      let id = 'var-' + n;
      while (variables[id]) id = 'var-' + ++n;
      variables[id] = { ...emptyVariable(), label: '新变量 ' + n };
      return { ...r, variables };
    });
  }
  function setGbrain(roleId, varId) {
    setReg((r) => ({ ...r, gbrain: { ...r.gbrain, [roleId]: { var: varId } } }));
  }
  function setHermes(key, varId) {
    setReg((r) => ({ ...r, hermes: { ...r.hermes, [key]: { var: varId } } }));
  }

  async function save() {
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch('/api/control/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ registry: reg }),
      });
      setResult(await res.json());
    } catch (e) {
      setResult({ error: String(e.message || e) });
    } finally {
      setBusy(false);
    }
  }

  const toneOf = (t) => (t === 'hermes' ? 'green' : t === 'workdash' ? 'accent' : 'purple');
  const isOn = (t) => (t === 'hermes' ? mounted.hermes : t === 'workdash' ? mounted.workdash : true);

  const refsOf = (id) => {
    let n = 0;
    for (const slot of slotsMeta) if (((gbrain[slot.id] || {}).var || '') === id) n += 1;
    if (((hermes.main || {}).var || '') === id) n += 1;
    for (const t of hermesTasks) if (((hermes[t.id] || {}).var || '') === id) n += 1;
    return n;
  };
  const varText = (id) => {
    const v = vars[id];
    if (!v) return '（未选择）';
    return (
      (v.label || '未命名') + ' · ' + (v.base_url ? hostOf(v.base_url) : '无接口') + ' / ' + (v.model || '无模型名')
    );
  };

  const gGroups = cats
    .map((c) => ({ ...c, items: slotsMeta.filter((s) => s.cat === c.id) }))
    .filter((g) => g.items.length);
  const gKnown = new Set(cats.map((c) => c.id));
  const gRest = slotsMeta.filter((s) => !s.cat || !gKnown.has(s.cat));
  if (gRest.length) gGroups.push({ id: '__rest', label: '其它', hint: '未归类的角色', items: gRest });

  const hGroups = hermesCats
    .map((c) => ({ ...c, items: hermesTasks.filter((s) => s.cat === c.id) }))
    .filter((g) => g.items.length);

  const mainV = vars[(hermes.main || {}).var] || null;
  const hermesModelLines = [
    'model:',
    '  default: ' + (mainV && mainV.model ? mainV.model : '（空：不改）'),
    '  provider: ' + (mainV && mainV.model ? (hermes.main || {}).var : '（空：不改）'),
    '  base_url: ' + ((mainV && mainV.base_url) || '（空）'),
    '  api_mode: ' + ((mainV && mainV.api_mode) || 'chat_completions'),
  ];

  const hermesProvLines = ['providers:'];
  let provCount = 0;
  for (const [id, v] of Object.entries(vars)) {
    if (!v.base_url && !v.api_key) continue;
    provCount++;
    hermesProvLines.push('  ' + id + ':');
    if (v.base_url) hermesProvLines.push('    base_url: ' + v.base_url);
    if (v.api_key) hermesProvLines.push('    api_key: 已设置');
  }
  if (hermesProvLines.length === 1) hermesProvLines.push('  （无：变量都没填接口或密钥）');

  const hermesAuxLines = ['auxiliary:'];
  let auxCount = 0;
  for (const t of hermesTasks) {
    const ref = (hermes[t.id] || {}).var || '';
    const v = vars[ref];
    if (!v || !v.model) continue;
    auxCount++;
    hermesAuxLines.push('  ' + t.id + ':');
    hermesAuxLines.push('    provider: custom:' + ref);
    hermesAuxLines.push('    model: ' + v.model);
  }
  if (auxCount === 0) hermesAuxLines.push('  （无：还没给任何辅助任务选变量）');

  const hermesEnvLines = varIds.filter((id) => vars[id] && vars[id].api_key).map((id) => id + '_API_KEY（大写）');
  if (!hermesEnvLines.length) hermesEnvLines.push('（无：没有变量填密钥）');

  const gbrainUrlLines = ['provider_base_urls:'];
  const seenRecipe = {};
  for (const v of Object.values(vars)) {
    const recipe = (v.gbrain || '').trim();
    if (!recipe || !v.base_url || seenRecipe[recipe]) continue;
    seenRecipe[recipe] = true;
    gbrainUrlLines.push('  ' + recipe + ': ' + v.base_url);
  }
  if (gbrainUrlLines.length === 1) gbrainUrlLines.push('  （无：变量都没填接口）');

  const gbrainKeyLines = [];
  const seenKey = {};
  for (const v of Object.values(vars)) {
    const recipe = (v.gbrain || '').trim();
    if (!recipe || !v.api_key || seenKey[recipe]) continue;
    seenKey[recipe] = true;
    gbrainKeyLines.push(recipe + '_api_key = 已设置');
  }
  if (!gbrainKeyLines.length) gbrainKeyLines.push('（无：变量都没填密钥）');

  const gbrainModelLines = [];
  let embedSkip = '';
  for (const slot of slotsMeta) {
    const v = vars[(gbrain[slot.id] || {}).var];
    if (!v || !v.model) continue;
    if (slot.filePlane) {
      embedSkip = slot.label;
      continue;
    }
    const recipe = (v.gbrain || '').trim();
    if (!recipe) continue;
    for (const key of slot.gbrain) gbrainModelLines.push(key + ' = ' + recipe + ':' + v.model);
  }
  if (!gbrainModelLines.length) gbrainModelLines.push('（没有角色选择带模型名的变量）');
  if (embedSkip) gbrainModelLines.push('⚠ ' + embedSkip + ' 跳过：文件级字段，需在「向量检索」页重建索引');

  const varSelect = (value, onChange) => (
    <select
      value={value || ''}
      onChange={(e) => onChange(e.target.value)}
      className="w-full rounded-lg border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-tertiary)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
    >
      <option value="">（不设置）</option>
      {varIds.map((id) => (
        <option key={id} value={id}>
          {varText(id)}
        </option>
      ))}
    </select>
  );

  return (
    <div className="space-y-6">
      <BlockCard
        step="1"
        title="模型变量"
        right={`${varIds.length} 个变量`}
        hint="每个变量是一整套模型配置：接口地址 + API 密钥 + 模型名（+ gbrain 类型）。第 2、3 区的每个模型位都从这些变量里选一个，选中后自动使用该变量的接口和密钥。"
      >
        <div className="space-y-3">
          {varIds.map((id) => {
            const v = vars[id] || {};
            const refs = refsOf(id);
            return (
              <div key={id} className={CARD_CLS + ' p-4 space-y-2'}>
                <div className="flex items-center gap-2">
                  <input
                    placeholder="变量名（如 111、快速、视觉）"
                    value={v.label || ''}
                    onChange={(e) => setVariable(id, { label: e.target.value })}
                    className="flex-1 rounded-lg border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-tertiary)] px-2 py-1.5 text-sm font-semibold outline-none focus:border-[var(--accent)]"
                  />
                  <Chip tone={refs ? 'purple' : 'muted'}>{refs} 处引用</Chip>
                  <button
                    disabled={refs > 0}
                    title={refs > 0 ? '先在第 2、3 区解除引用才能删除' : '删除这个变量'}
                    onClick={() => removeVariable(id)}
                    className="shrink-0 rounded-lg border px-2 py-1 text-xs text-red-400 disabled:opacity-40"
                  >
                    删除
                  </button>
                </div>
                <input
                  placeholder="接口地址 base_url（如 https://api.example.com/v1）"
                  value={v.base_url || ''}
                  onChange={(e) => setVariable(id, { base_url: e.target.value })}
                  className={INPUT_CLS}
                />
                <input
                  placeholder="API 密钥"
                  value={v.api_key || ''}
                  onChange={(e) => setVariable(id, { api_key: e.target.value })}
                  className={INPUT_CLS}
                />
                <input
                  placeholder="模型名（如 qwen3.7-flash）"
                  value={v.model || ''}
                  onChange={(e) => setVariable(id, { model: e.target.value })}
                  className={INPUT_CLS}
                />
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-xs text-[var(--text-secondary)]">gbrain 类型</span>
                  <select
                    value={v.gbrain || ''}
                    onChange={(e) => setVariable(id, { gbrain: e.target.value })}
                    className={INPUT_CLS}
                  >
                    <option value="">（不用于 gbrain）</option>
                    {recipes.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-xs text-[var(--text-secondary)]">协议 api_mode</span>
                  <select
                    value={v.api_mode || 'chat_completions'}
                    onChange={(e) => setVariable(id, { api_mode: e.target.value })}
                    className={INPUT_CLS}
                  >
                    {API_MODES.map(([val, label]) => (
                      <option key={val} value={val}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            );
          })}
          {!varIds.length ? (
            <div className="text-[11px] text-[var(--text-secondary)]">还没有变量，点下面的按钮添加一个。</div>
          ) : null}
          <button
            onClick={addVariable}
            className="w-full rounded-xl border border-dashed py-2.5 text-sm text-[var(--text-secondary)]"
          >
            + 添加变量
          </button>
        </div>
      </BlockCard>

      <BlockCard
        step="2"
        tone="green"
        title="Hermes 模型"
        right={mounted.hermes ? '已挂载' : '未挂载'}
        hint="Hermes 分主模型和辅助模型：主模型负责对话，辅助模型负责看图、语音、压缩、标题等旁路任务。每个位置从第 1 区的变量里选一个即可。"
      >
        {!mounted.hermes ? (
          <div className="rounded-xl bg-yellow-500/10 px-3 py-2 text-xs text-yellow-400">
            Hermes config.yaml 未挂载进容器，保存时这一路会跳过。
          </div>
        ) : null}

        <div className="space-y-2">
          <SubTitle tone="green">主模型 → model: 块</SubTitle>
          {varSelect((hermes.main || {}).var, (v) => setHermes('main', v))}
          <div className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {mainV && mainV.model
              ? '将使用 ' + (mainV.base_url || '默认接口') + ' / ' + mainV.model
              : '未选变量时 model: 块保持原样'}
          </div>
        </div>

        <div className="space-y-5">
          {hGroups.map((g) => (
            <div key={g.id}>
              <div className="flex items-baseline gap-2 px-1 pb-1.5">
                <span className="text-xs font-bold tracking-wide text-[var(--accent)]">{g.label}</span>
                <span className="text-[11px] leading-tight text-[var(--text-secondary)]">{g.hint}</span>
                <span className="ml-auto text-[11px] text-[var(--text-secondary)]">{g.items.length} 项</span>
              </div>
              <div
                className={
                  CARD_CLS +
                  ' overflow-hidden divide-y divide-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)]'
                }
              >
                {g.items.map((t) => {
                  const v = vars[(hermes[t.id] || {}).var] || null;
                  return (
                    <div key={t.id} className="space-y-1.5 px-4 py-3">
                      <div className="text-sm font-medium">
                        {t.label}
                        {t.desc ? (
                          <span className="text-xs font-normal text-[var(--text-secondary)]"> · {t.desc}</span>
                        ) : null}
                      </div>
                      {varSelect((hermes[t.id] || {}).var, (val) => setHermes(t.id, val))}
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {v && v.model ? '当前：' + (v.base_url || '默认接口') + ' / ' + v.model : '未选择时不写这个任务'}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="space-y-1.5">
          <SubTitle tone="green">保存后写入 config.yaml</SubTitle>
          <Preview lines={hermesModelLines} />
          <Preview lines={hermesProvLines} />
          <Preview lines={hermesAuxLines} />
        </div>

        <div className="space-y-1.5">
          <SubTitle tone="green">追加到 ~/.hermes/.env 的键</SubTitle>
          <Preview lines={hermesEnvLines} />
        </div>
      </BlockCard>

      <BlockCard
        step="3"
        tone="purple"
        title="gbrain 模型"
        right={`${slotsMeta.length} 个角色`}
        hint="gbrain 按角色读模型：每个角色从第 1 区的变量里选一个，保存后写成「配置键 = 类型:模型名」。嵌入模型是文件级字段，改动需在「向量检索」页重建索引。"
      >
        <div className="space-y-1.5">
          <SubTitle tone="purple">服务商地址与密钥（按变量的 gbrain 类型归位）</SubTitle>
          <Preview lines={gbrainUrlLines} />
          <Preview lines={gbrainKeyLines} />
        </div>

        <div className="space-y-5">
          {gGroups.map((g) => (
            <div key={g.id}>
              <div className="flex items-baseline gap-2 px-1 pb-1.5">
                <span className="text-xs font-bold tracking-wide text-[var(--accent)]">{g.label}</span>
                <span className="text-[11px] leading-tight text-[var(--text-secondary)]">{g.hint}</span>
                <span className="ml-auto text-[11px] text-[var(--text-secondary)]">{g.items.length} 项</span>
              </div>
              <div
                className={
                  CARD_CLS +
                  ' overflow-hidden divide-y divide-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)]'
                }
              >
                {g.items.map((slot) => {
                  const v = vars[(gbrain[slot.id] || {}).var] || null;
                  const note =
                    slot.id === 'default'
                      ? '未选择时，gbrain 用内置默认模型'
                      : '未选择时不写这个键，保持现状';
                  return (
                    <div key={slot.id} className="space-y-1.5 px-4 py-3">
                      <div className="text-sm font-medium">
                        {slot.label}
                        {slot.desc ? (
                          <span className="text-xs font-normal text-[var(--text-secondary)]"> · {slot.desc}</span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Chip tone="purple">写入 {slot.gbrain.join('、')}</Chip>
                        {(slot.also || []).map((a) => (
                          <Chip key={a} tone={isOn(a) ? toneOf(a) : 'muted'}>
                            {isOn(a) ? '→ ' + a : '→ ' + a + '（未挂载）'}
                          </Chip>
                        ))}
                      </div>
                      {varSelect((gbrain[slot.id] || {}).var, (val) => setGbrain(slot.id, val))}
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {v && v.model
                          ? '当前：' + ((v.gbrain || '') ? v.gbrain + ':' : '') + v.model
                          : v
                            ? '所选变量还没填模型名'
                            : note}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="space-y-1.5">
          <SubTitle tone="purple">保存后会写成</SubTitle>
          <Preview lines={gbrainModelLines} />
        </div>
      </BlockCard>

      <div>
        <div className="px-1 pb-2 text-xs font-bold tracking-wide text-[var(--text-secondary)]">保存并应用</div>
        <button
          disabled={busy}
          onClick={save}
          className="w-full rounded-xl bg-[var(--accent)] py-3 font-medium text-white disabled:opacity-50"
        >
          {busy ? '正在应用…' : '保存并应用'}
        </button>
        <div className="mt-3">
          <ApplyResult result={result} />
        </div>
      </div>
    </div>
  );
}


