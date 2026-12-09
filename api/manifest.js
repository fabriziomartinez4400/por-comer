// Serves the web app manifest. The start URL carries the access key the person
// opened the app with, so the installed app opens already signed in. No key is stored here.
export default function handler(req, res) {
  const k = String((req.query && req.query.k) || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  const en = String((req.query && req.query.l) || "") === "en";
  const start = (k ? "/?k=" + k : "/") + (en ? (k ? "&" : "?") + "l=en" : "");
  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send(JSON.stringify({
    id: "/",
    name: en ? "Places to Eat" : "Por comer",
    short_name: en ? "Places to Eat" : "Por comer",
    description: en ? "Restaurants to try in London" : "Restaurantes por visitar en Lima y Londres",
    start_url: start,
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#ffffff",
    theme_color: "#c8102e",
    lang: en ? "en" : "es",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
    ]
  }));
}
