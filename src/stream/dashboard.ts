// src/stream/dashboard.ts
// Mission Control — aggregates all bot overlays into one dashboard page.

import express from "express";
import { createServer } from "http";
import { createRequire } from "node:module";
import path from "path";
import { fileURLToPath } from "url";
import type { BotRoleConfig } from "../bot/role.js";
import { getStashSummary } from "../skills/stash-ledger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DASHBOARD_PORT = 3010;
const require = createRequire(import.meta.url);
const socketClientRoot = path.join(path.dirname(require.resolve("socket.io/package.json")), "client-dist");

export function startDashboard(roster: BotRoleConfig[]) {
  const app = express();
  const http = createServer(app);

  // Keep Mission Control on the same installed Socket.IO bundle as the overlays.
  // Expose only these two files, not the dependency directory.
  for (const asset of ["socket.io.min.js", "socket.io.min.js.map"]) {
    app.get(`/assets/${asset}`, (_req, res) => {
      res.sendFile(asset, { root: socketClientRoot });
    });
  }

  // Serve dashboard static files
  app.use(express.static(path.join(__dirname, "../../dashboard")));

  // API endpoint: live stash contents (from chest snapshots at each deposit/withdraw)
  app.get("/api/stash", (_req, res) => {
    res.json(getStashSummary());
  });

  // API endpoint: bot roster info (ports, names, roles)
  app.get("/api/roster", (_req, res) => {
    res.json(
      roster.map((r) => ({
        name: r.name,
        role: r.role,
        viewerPort: r.viewerPort,
        overlayPort: r.overlayPort,
      })),
    );
  });

  http.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.log(`[Dashboard] Port ${DASHBOARD_PORT} in use — dashboard disabled.`);
      return;
    }
    console.error("[Dashboard] Server error:", err);
  });

  http.listen(DASHBOARD_PORT, process.env.SWARM_BIND_HOST || undefined, () => {
    console.log(`[Dashboard] Mission Control at http://localhost:${DASHBOARD_PORT}`);
  });
}
