import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = "G:/work/harness/clients/web/public";
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

http.createServer(async (req, res) => {
  const url = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  try {
    const file = path.join(root, url);
    const body = await readFile(file);
    res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(4187, "127.0.0.1", () => console.log("http://127.0.0.1:4187"));

