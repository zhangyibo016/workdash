'use client';

import { createContext, useContext, useEffect, useState } from 'react';

const MobileNavContext = createContext({
  open: false,
  setOpen: () => {},
  collapsed: true,
  setCollapsed: () => {},
});

const STORAGE_KEY = 'wd-sidebar-collapsed';

export function MobileNavProvider({ children }) {
  const [open, setOpen] = useState(false);
  // 默认折叠（ChatGPT 式窄栏），用户手动展开后记住选择
  const [collapsed, setCollapsedState] = useState(true);

  useEffect(() => {
    try {
      if (localStorage.getItem(STORAGE_KEY) === 'open') {
        setCollapsedState(false);
      }
    } catch {
      /* noop */
    }
  }, []);

  const setCollapsed = (value) => {
    setCollapsedState(value);
    try {
      localStorage.setItem(STORAGE_KEY, value ? 'collapsed' : 'open');
    } catch {
      /* noop */
    }
  };

  return (
    <MobileNavContext.Provider value={{ open, setOpen, collapsed, setCollapsed }}>
      {children}
    </MobileNavContext.Provider>
  );
}

export function useMobileNav() {
  return useContext(MobileNavContext);
}

export function useSidebarCollapsed() {
  const { collapsed, setCollapsed } = useContext(MobileNavContext);
  return { collapsed, setCollapsed };
}
