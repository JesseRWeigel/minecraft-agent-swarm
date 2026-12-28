// Run: npm run download-skills
// Voyager files are trusted executable code. Keep imports tied to a reviewed
// upstream revision and never replace a local operator-authored skill.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = path.join(__dirname, "../skills/voyager");
const REVISION = "55e45a880755d0c8c66ca7fb5fe7962ac8974f89";
const DIRECTORY = "skill_library/trial1/skill/code";
const API_URL = `https://api.github.com/repos/MineDojo/Voyager/contents/${DIRECTORY}?ref=${REVISION}`;
const RAW_ROOT = `https://raw.githubusercontent.com/MineDojo/Voyager/${REVISION}/${DIRECTORY}/`;

async function checkedFetch(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "minecraft-ai-streamer" },
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Upstream fetch failed: HTTP ${response.status}`);
  return response;
}

function fileStat(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

async function download() {
  console.log(`Fetching Voyager skill list at ${REVISION}...`);
  const files = await (await checkedFetch(API_URL)).json();
  if (!Array.isArray(files)) throw new Error("Invalid Voyager skill listing");
  const jsFiles = files.filter((file) => typeof file?.name === "string" && file.name.endsWith(".js"));
  if (!jsFiles.length) throw new Error("Empty Voyager skill listing");

  if (!fs.lstatSync(path.dirname(OUTPUT_DIR)).isDirectory() || !fs.lstatSync(OUTPUT_DIR).isDirectory()) {
    throw new Error("Voyager destination must be a real directory");
  }
  const staged = [];
  const seen = new Set();
  for (const file of jsFiles) {
    if (
      file.type !== "file" ||
      !/^[A-Za-z0-9_-]+\.js$/.test(file.name) ||
      !/^[0-9a-f]{40}$/.test(file.sha) ||
      seen.has(file.name.toLowerCase())
    ) {
      throw new Error("Invalid or duplicate Voyager skill entry");
    }
    seen.add(file.name.toLowerCase());
    const code = Buffer.from(await (await checkedFetch(RAW_ROOT + file.name)).arrayBuffer());
    const digest = createHash("sha1").update(`blob ${code.length}\0`).update(code).digest("hex");
    if (digest !== file.sha) throw new Error(`Blob integrity check failed: ${file.name}`);

    const dest = path.join(OUTPUT_DIR, file.name);
    const existing = fileStat(dest);
    if (existing) {
      if (!existing.isFile() || !fs.readFileSync(dest).equals(code)) {
        throw new Error(`Refusing to overwrite existing Voyager skill: ${file.name}`);
      }
    } else {
      staged.push({ dest, code });
    }
  }

  // Only begin writing after all downloads and existing paths are validated.
  // Exclusive creation prevents replacing a file created since preflight.
  for (const { dest, code } of staged) {
    fs.writeFileSync(dest, code, { flag: "wx" });
  }
  console.log(`Verified ${jsFiles.length} Voyager skills; added ${staged.length}, preserved existing files.`);
}

download().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
