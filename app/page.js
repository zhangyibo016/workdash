import DashboardHome from '@/components/dashboard/DashboardHome';

/**
 * 根路由：只渲染新版 v3 工作台。
 *
 * 经典 UI（v2）已删除——不再读取 wd-ui cookie，也不再重定向到 /chat。
 * /chat 仍可单独访问（Hermes 聊天页），但外壳与配色统一走 v3。
 */
export default function RootPage() {
  return <DashboardHome />;
}
