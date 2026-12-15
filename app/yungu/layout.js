// No force-dynamic here: this layout renders nothing but `children`, and the
// page below it is a client component with its own session cache. Keeping the
// segment static lets Next prefetch the shell, so sidebar navigation to /yungu
// starts rendering instantly instead of waiting on a server roundtrip.
export const metadata = {
  title: '云谷小课堂',
  description: '云谷课表、作业与提交',
};

export default function YunguLayout({ children }) {
  return children;
}
