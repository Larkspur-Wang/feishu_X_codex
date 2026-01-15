const fs = require("fs");
const path = require("path");
const https = require("https");
const { URL } = require("url");
const { spawn } = require("child_process");
const os = require("os");
const pty = require("node-pty");
const lark = require("@larksuiteoapi/node-sdk");

function loadConfig() {
  const configPath =
    process.env.CONFIG_PATH || path.join(process.cwd(), "config.json");
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Missing config file: ${configPath}. Copy config.example.json to config.json and fill values.`
    );
  }
  const raw = fs.readFileSync(configPath, "utf8");
  return JSON.parse(raw);
}

function ensureArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return [value];
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" || arg === "--working-dir") {
      result.workingDir = argv[i + 1] || "";
      i += 1;
      continue;
    }
    if (arg.startsWith("--dir=")) {
      result.workingDir = arg.slice("--dir=".length);
      continue;
    }
    if (arg.startsWith("--working-dir=")) {
      result.workingDir = arg.slice("--working-dir=".length);
      continue;
    }
  }
  return result;
}

function postWebhook(webhookUrl, text) {
  if (!webhookUrl) return Promise.resolve();
  const url = new URL(webhookUrl);
  const body = JSON.stringify({
    msg_type: "text",
    content: { text },
  });
  const options = {
    method: "POST",
    hostname: url.hostname,
    path: url.pathname + url.search,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  };
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      res.on("data", () => {});
      res.on("end", resolve);
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function stripAnsi(input) {
  if (!input) return "";
  return input
    .replace(
      /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g,
      ""
    )
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\r/g, "")
    .replace(/\u0008/g, "");
}

function sanitizeOutput(input) {
  if (!input) return "";
  const lines = input.split("\n");
  const filtered = [];
  const uiPatterns = [
    /^\s*[│╭╰╮╯─]+/, // box drawing
    /^\s*Tip:/,
    /^\s*model:\s*/i,
    /^\s*directory:\s*/i,
    /^\s*100% context left/i,
    /^\s*›\s*/, // prompt/input echo
    /^\s*•\s*Working/i,
    /^\s*◦\s*Working/i,
  ];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/g, "");
    if (!line.trim()) continue;
    let drop = false;
    for (const re of uiPatterns) {
      if (re.test(line)) {
        drop = true;
        break;
      }
    }
    if (drop) continue;
    filtered.push(line);
  }
  // remove consecutive duplicates
  const deduped = [];
  for (const line of filtered) {
    if (deduped.length === 0 || deduped[deduped.length - 1] !== line) {
      deduped.push(line);
    }
  }
  return deduped.join("\n");
}

function formatExitMessage(exitCode, output) {
  const header = `codex exited with code ${exitCode}`;
  return `${header}\n---\n${output}`;
}

function createPtyProcess(commandLine, cwd, env) {
  const isWin = process.platform === "win32";
  const shell = isWin ? "cmd.exe" : "bash";
  const args = isWin ? ["/c", commandLine] : ["-lc", commandLine];
  return pty.spawn(shell, args, {
    name: "xterm-color",
    cols: 120,
    rows: 30,
    cwd: cwd || process.cwd(),
    env: { ...process.env, ...env },
  });
}

function resolveCodexHome(config) {
  return (
    config.codexHome ||
    process.env.CODEX_HOME ||
    path.join(os.homedir(), ".codex")
  );
}

function findLatestSessionFile(codexHome) {
  const root = path.join(codexHome, "sessions");
  if (!fs.existsSync(root)) return "";
  const stack = [root];
  let latest = { path: "", mtime: 0 };
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        let stat = null;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        const mtime = stat.mtimeMs || 0;
        if (mtime > latest.mtime) {
          latest = { path: full, mtime };
        }
      }
    }
  }
  return latest.path;
}

function extractAssistantTextFromEvent(obj) {
  if (!obj || !obj.type) return null;
  if (
    obj.type === "response_item" &&
    obj.payload &&
    obj.payload.type === "message" &&
    obj.payload.role === "assistant"
  ) {
    const parts = Array.isArray(obj.payload.content) ? obj.payload.content : [];
    const text = parts
      .filter((p) => p && p.type === "output_text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
    return text || null;
  }
  if (obj.type === "event_msg" && obj.payload && obj.payload.type === "agent_message") {
    const msg = obj.payload.message;
    if (typeof msg === "string" && msg.trim()) return msg;
  }
  return null;
}

async function main() {
  const config = loadConfig();
  const cliArgs = parseArgs(process.argv.slice(2));
  const appId = config.appId;
  const appSecret = config.appSecret;
  if (!appId || !appSecret) {
    throw new Error("appId/appSecret are required in config.json.");
  }
  const allowedOpenIds = ensureArray(config.allowedOpenIds);
  if (allowedOpenIds.length === 0) {
    console.warn(
      "Warning: allowedOpenIds is empty. Anyone who can DM the bot can control the CLI."
    );
  }

  const codexCommand = config.codexCommand || "codex";
  const codexArgs = ensureArray(config.codexArgs).join(" ");
  const commandLine = codexArgs ? `${codexCommand} ${codexArgs}` : codexCommand;
  const workingDir =
    cliArgs.workingDir ||
    process.env.npm_config_dir ||
    process.env.npm_config_working_dir ||
    config.workingDir ||
    process.env.WORKING_DIR ||
    "";
  const outputMaxBytes = Number(config.outputMaxBytes || 20000);
  const webhookUrl = config.webhookUrl || "";
  const debugLogs = Boolean(config.debugLogs);
  const replyOnReceive = Boolean(config.replyOnReceive);
  const replyText = config.replyText || "已送入 Codex";
  const idlePushMs = Number(config.idlePushMs || 10000);
  const sendToUserOnIdle = Boolean(config.sendToUserOnIdle);
  const maxMessageChars = Number(config.maxMessageChars || 3500);
  const mode = (config.mode || "tui").toLowerCase();
  const codexHome = resolveCodexHome(config);
  const outputSource = (config.outputSource || "session").toLowerCase();

  console.log(
    `[bridge] workingDir: ${workingDir || "(default)"} | mode: ${mode} | outputSource: ${outputSource}`
  );
  if (debugLogs) {
    console.log("[bridge] argv:", process.argv.slice(2));
  }

  let outputBuffer = "";
  let codexExited = false;
  let idleTimer = null;
  let lastSentIndex = 0;
  let lastSenderOpenId = "";
  let execHasSession = false;
  let execQueue = Promise.resolve();
  let child = null;
  let sessionFilePath = "";
  let sessionFilePos = 0;
  let sessionRemainder = "";
  let lastAssistantKey = "";
  let lastPushedAssistantKey = "";

  if (mode === "tui") {
    child = createPtyProcess(commandLine, workingDir, config.env);
    child.onData((data) => {
      process.stdout.write(data);
      outputBuffer += data;
      if (outputBuffer.length > outputMaxBytes) {
        const trimmed = outputBuffer.slice(outputBuffer.length - outputMaxBytes);
        const removed = outputBuffer.length - trimmed.length;
        outputBuffer = trimmed;
        lastSentIndex = Math.max(0, lastSentIndex - removed);
      }
      if (idleTimer) clearTimeout(idleTimer);
      if (idlePushMs > 0) {
        idleTimer = setTimeout(async () => {
          let payload = "";
          if (outputSource === "session") {
            if (!sessionFilePath || !fs.existsSync(sessionFilePath)) {
              sessionFilePath = findLatestSessionFile(codexHome);
              sessionFilePos = 0;
              sessionRemainder = "";
            }
            if (!sessionFilePath) return;
            let stat = null;
            try {
              stat = fs.statSync(sessionFilePath);
            } catch {
              return;
            }
            if (stat.size < sessionFilePos) {
              sessionFilePos = 0;
              sessionRemainder = "";
            }
            const readSize = stat.size - sessionFilePos;
            if (readSize > 0) {
              const fd = fs.openSync(sessionFilePath, "r");
              const buf = Buffer.alloc(readSize);
              fs.readSync(fd, buf, 0, readSize, sessionFilePos);
              fs.closeSync(fd);
              sessionFilePos = stat.size;
              sessionRemainder += buf.toString("utf8");
              const lines = sessionRemainder.split(/\r?\n/);
              sessionRemainder = lines.pop() || "";
              for (const line of lines) {
                if (!line.trim()) continue;
                let obj = null;
                try {
                  obj = JSON.parse(line);
                } catch {
                  continue;
                }
                const text = extractAssistantTextFromEvent(obj);
                if (text) {
                  const key = `${obj.timestamp || ""}:${text}`;
                  lastAssistantKey = key;
                  payload = text;
                }
              }
            }
            if (!payload || lastAssistantKey === lastPushedAssistantKey) return;
            lastPushedAssistantKey = lastAssistantKey;
          } else {
            const delta = outputBuffer.slice(lastSentIndex);
            if (!delta.trim()) return;
            lastSentIndex = outputBuffer.length;
            const cleanDelta = sanitizeOutput(stripAnsi(delta));
            if (!cleanDelta.trim()) return;
            payload =
              cleanDelta.length > maxMessageChars
                ? cleanDelta.slice(cleanDelta.length - maxMessageChars)
                : cleanDelta;
          }
          if (!payload.trim()) return;
          if (payload.length > maxMessageChars) {
            payload = `[tail ${maxMessageChars} chars]\n${payload.slice(
              payload.length - maxMessageChars
            )}`;
          }
          try {
            await postWebhook(
              webhookUrl,
              payload
            );
            if (sendToUserOnIdle && lastSenderOpenId) {
              await replyToUser(
                lastSenderOpenId,
                payload
              );
            }
            if (debugLogs) {
              console.log("[bridge] idle push sent.");
            }
          } catch (err) {
            console.error("[bridge] idle push failed:", err.message);
          }
        }, idlePushMs);
      }
    });
    child.onExit(async ({ exitCode }) => {
      codexExited = true;
      const message = formatExitMessage(exitCode, outputBuffer || "(no output)");
      try {
        await postWebhook(webhookUrl, message);
        console.log("\n[bridge] output sent to Feishu webhook.");
      } catch (err) {
        console.error("\n[bridge] failed to send webhook:", err.message);
      }
    });
  } else {
    console.log("[bridge] exec mode enabled (non-interactive).");
  }

  const dispatcher = new lark.EventDispatcher({
    encryptKey: config.encryptKey,
  });

  const apiClient = new lark.Client({
    appId,
    appSecret,
    loggerLevel: lark.LoggerLevel.error,
  });

  async function replyToUser(openId, text) {
    if (!openId || !text) return;
    try {
      await apiClient.im.message.create({
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: openId,
          msg_type: "text",
          content: JSON.stringify({ text }),
        },
      });
    } catch (err) {
      if (debugLogs) {
        console.error("[bridge] reply failed:", err.message);
      }
    }
  }

  dispatcher.register({
    "im.message.receive_v1": async (data) => {
      if (debugLogs) {
        console.log("[bridge] event received:", JSON.stringify(data));
      }
      const openId = data?.sender?.sender_id?.open_id;
      if (openId) lastSenderOpenId = openId;
      if (
        allowedOpenIds.length > 0 &&
        (!openId || !allowedOpenIds.includes(openId))
      ) {
        if (debugLogs) {
          console.log("[bridge] blocked sender:", openId || "(unknown)");
        }
        return;
      }
      const content = data?.message?.content;
      if (!content) return;
      let text = "";
      try {
        const parsed = JSON.parse(content);
        text = parsed.text || "";
      } catch {
        return;
      }
      if (!text.trim()) return;
      if (debugLogs) {
        console.log("[bridge] text:", text);
      }
      if (codexExited) {
        console.warn("[bridge] codex already exited; input ignored.");
        if (replyOnReceive) {
          await replyToUser(openId, "Codex 已退出，输入未生效");
        }
        return;
      }
      if (mode === "tui") {
        const isWin = process.platform === "win32";
        const lineBreak = isWin ? "\r" : "\n";
        child.write(
          text.endsWith("\n") || text.endsWith("\r") ? text : `${text}${lineBreak}`
        );
        if (replyOnReceive) {
          await replyToUser(openId, replyText);
        }
        if (outputSource === "session") {
          if (!sessionFilePath || !fs.existsSync(sessionFilePath)) {
            sessionFilePath = findLatestSessionFile(codexHome);
            sessionFilePos = 0;
            sessionRemainder = "";
          }
        }
      } else {
        execQueue = execQueue.then(async () => {
          const tmpDir = path.join(process.cwd(), ".bridge");
          if (!fs.existsSync(tmpDir)) {
            fs.mkdirSync(tmpDir, { recursive: true });
          }
          const outPath = path.join(tmpDir, "last_message.txt");
          const args = [];
          if (execHasSession) {
            args.push("exec", "resume", "--last");
          } else {
            args.push("exec");
          }
          if (workingDir) {
            args.push("--cd", workingDir);
          }
          args.push("--color", "never", "--output-last-message", outPath);
          args.push(text);
          if (debugLogs) {
            console.log("[bridge] exec args:", args.join(" "));
          }
          await new Promise((resolve, reject) => {
            const proc = spawn(codexCommand, args, {
              stdio: debugLogs ? "inherit" : "ignore",
              env: { ...process.env, ...config.env },
            });
            proc.on("exit", (code) => {
              if (code === 0) return resolve();
              reject(new Error(`codex exec failed with code ${code}`));
            });
            proc.on("error", reject);
          });
          execHasSession = true;
          let payload = "";
          try {
            payload = fs.readFileSync(outPath, "utf8");
          } catch {
            payload = "(no output)";
          }
          const cleanPayload = sanitizeOutput(stripAnsi(payload));
          if (replyOnReceive) {
            await replyToUser(openId, replyText);
          }
          await postWebhook(webhookUrl, cleanPayload || "(no output)");
          if (sendToUserOnIdle && openId) {
            await replyToUser(openId, cleanPayload || "(no output)");
          }
        });
      }
    },
  });

  const wsClient = new lark.WSClient({
    appId,
    appSecret,
    loggerLevel: lark.LoggerLevel.info,
  });

  wsClient.start({ eventDispatcher: dispatcher });

  process.on("SIGINT", () => {
    if (!codexExited && child) {
      child.kill();
    }
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("[bridge] fatal:", err.message);
  process.exit(1);
});
