export default function manifest() {
  return {
    name: process.env.APP_NAME || "WorkDash",
    short_name: process.env.APP_NAME || "WorkDash",
    short_name: "WorkDash",
    description: "Self-hosted workspace: chat, DingTalk, calendar, projects, kanban, meetings",
    start_url: "/",
    display: "standalone",
    background_color: "#f6f4ee",
    theme_color: "#f6f4ee",
    orientation: "any",
    scope: "/",
    icons: [
      {
        src: "/icons/icon-192x192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512x512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-maskable-512x512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
    categories: ["productivity", "utilities"],
  };
}
