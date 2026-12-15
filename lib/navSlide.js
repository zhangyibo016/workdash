/**
 * 界面切换的「滑出、跳转」：给当前页根容器加 slide-out-left 后立刻发起
 * 跳转，不和旧的「先播完再跳」一样——那会在导航等待期里留一截冻结的半屏，
 * 再突变成新页，看起来一顿一顿的。
 *
 * 加类 → 立即 router.push：Next 的软导航在拿到新 RSC 之前旧页还在，滑出
 * 正好盖住这段等待；新页就绪后从右侧滑入，两段动作无缝衔接成一次滑动。
 *
 * 只在普通左键单击时拦截（Ctrl/Cmd/Shift/alt/中键/右键都不碰，新标签
 * 页打开、复制链接这些原行为全部保留）。系统「减少动态」时直接跳，不播。
 */

const YUNGU_ROOTS = '[data-page="yungu"], [data-page="yungu-task"]';

function modifierKey(event) {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

export function slideOutAndGo(event, router, href, { selector = YUNGU_ROOTS } = {}) {
  if (modifierKey(event) || (event.button !== undefined && event.button !== 0)) return;
  event.preventDefault();

  if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    router.push(href);
    return;
  }

  const root = document.querySelector(selector);
  if (root) root.classList.add('slide-out-left');
  router.push(href);
}