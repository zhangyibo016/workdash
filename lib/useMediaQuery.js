'use client';

import { useEffect, useState } from 'react';

/* SSR 安全的媒体查询 hook。
   用法：const isDesktop = useMediaQuery('(min-width: 768px)');
   初始值统一取 false（= 移动端布局），等挂载后再校正 —— 服务端没有
   window，硬读 matchMedia 会直接抛异常把整页打成 500。 */
export function useMediaQuery(query) {
  const [matches, setMatches] = useState(false);

  useEffect(() => {
    const mql = window.matchMedia(query);
    const update = () => setMatches(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [query]);

  return matches;
}
