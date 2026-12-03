/* global process */
// The API server, run on Render. It mounts the handlers in api/ (written in
// the Vercel style, handler(req, res)) at /api/<name>. The frontend on Vercel
// reaches it through a rewrite of /api/* in client/vercel.json, so to the
// browser the API is still on the same site and its cookies work unchanged.
import express from "express";
import admin from "./api/admin.js";
import backup from "./api/backup.js";
import catalog from "./api/catalog.js";
import extras from "./api/extras.js";
import flags from "./api/flags.js";
import library from "./api/library.js";
import playlists from "./api/playlists.js";
import queue from "./api/queue.js";
import rooms from "./api/rooms.js";

const handlers = { admin, backup, catalog, extras, flags, library, playlists, queue, rooms };

const app = express();
app.disable("x-powered-by");
// Vercel took request bodies up to about 4.5 MB (backups, big imports).
app.use(express.json({ limit: "5mb" }));

// Render's health check. It does not touch the database, so a database
// hiccup does not make Render restart the service.
app.get("/api/health", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true });
});

for (const [name, handler] of Object.entries(handlers)) {
  app.all(`/api/${name}`, handler);
}

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

// Malformed JSON, a body over the limit, or a handler that threw.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  if (res.headersSent) return;
  res.status(status).json({ error: status >= 500 ? "Server error" : err.message });
});

const port = Number(process.env.PORT) || 3001;
app.listen(port, () => console.log(`API listening on port ${port}`));
