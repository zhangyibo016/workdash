/**
 * KaTeX 字体预热。
 *
 * 为什么需要：KaTeX 的 CSS 是 `font-display: block`，浏览器在字体真正
 * 下载完之前不会画字形（最多静默 3 秒）。而 Chrome 只会为「已经进入
 * 绘制范围」的文本取字体——会话很长时，用户滚到一段含 `\mathbb` /
 * `\mathcal` / `\mathfrak` 的公式，才会现场去取 KaTeX_AMS/Caligraphic/
 * Fraktur，这几百毫秒里公式是空白的，看起来就像「滚动后公式要等一会
 * 才出现」。这和 KaTeX 解析缓存无关，缓存再快也救不了字体。
 *
 * 做法：聊天页一加载就把所有 KaTeX_* 字体面显式 load 一遍（约 250KB
 * woff2，全部长缓存），等会话历史/REST 回来时字体早已就绪，滚动不再
 * 触发新的字体请求。只跑一次；CSS 尚未生效时返回 false，调用方可重试。
 */

let warmed = false;

export function warmUpKatexFonts() {
  if (warmed) return true;
  if (typeof document === 'undefined' || !document.fonts) return false;

  const faces = [];
  for (const face of document.fonts) {
    const family = String(face?.family || '').replace(/["']/g, '');
    if (family.startsWith('KaTeX_')) faces.push(face);
  }
  // CSS 还没注入时一个字体面都看不到，交给下一次调用。
  if (faces.length === 0) return false;

  warmed = true;
  for (const face of faces) {
    try {
      const pending = face.load();
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch {
      // 字体加载失败不影响正文，浏览器会按 font-display 规则回退。
    }
  }
  return true;
}