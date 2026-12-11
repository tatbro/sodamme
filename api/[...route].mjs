import crypto from "node:crypto";

const DEFAULT_STATE = {
  interval: 30,
  tableCount: 0,
  perTable: 4,
  participants: [],
  groups: [],
  running: false,
  endsAt: null,
};

function getConfig() {
  const token = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_OWNER;
  const repo = process.env.GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH || "main";
  const path = process.env.GITHUB_STATE_PATH || "data/state.json";
  const adminPassword = process.env.ADMIN_PASSWORD || "";

  if (!token || !owner || !repo) {
    throw new Error("GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO 환경변수가 필요합니다.");
  }
  return { token, owner, repo, branch, path, adminPassword };
}

function createToken(adminPassword) {
  const secret = process.env.SESSION_SECRET || adminPassword || "sodam-secret";
  return crypto.createHmac("sha256", secret).update("sodam-admin").digest("hex");
}

function isAuthorized(req, adminPassword) {
  if (!adminPassword) return false;
  const auth = req.headers?.authorization || req.headers?.Authorization || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return match[1].trim() === createToken(adminPassword);
}

async function readStateFromGitHub(cfg) {
  const url = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${encodeURIComponent(
    cfg.path
  )}?ref=${encodeURIComponent(cfg.branch)}`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (res.status === 404) {
    return { state: structuredClone(DEFAULT_STATE), sha: null };
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub 읽기 실패 (${res.status}): ${errText.slice(0, 120)}`);
  }

  const data = await res.json();
  const decoded = Buffer.from(data.content, "base64").toString("utf8");
  const parsed = JSON.parse(decoded);
  const baseState = parsed && typeof parsed === "object" && parsed.state ? parsed.state : parsed;

  return {
    state: {
      ...structuredClone(DEFAULT_STATE),
      ...(baseState && typeof baseState === "object" ? baseState : {}),
      participants: Array.isArray(baseState?.participants) ? baseState.participants : [],
      groups: Array.isArray(baseState?.groups) ? baseState.groups : [],
    },
    sha: data.sha,
  };
}

async function writeStateToGitHub(cfg, nextState, sha) {
  const url = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${encodeURIComponent(
    cfg.path
  )}`;
  const contentBase64 = Buffer.from(
    JSON.stringify(nextState, null, 2),
    "utf8"
  ).toString("base64");

  const body = {
    message: "chore: update sodam state",
    content: contentBase64,
    branch: cfg.branch,
    ...(sha ? { sha } : {}),
  };

  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub 저장 실패 (${res.status}): ${errText.slice(0, 120)}`);
  }
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

function buildGroups(participants, tableCount, perTable) {
  const list = [...participants];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }

  if (!list.length) return [];

  const groups = [];
  if (Number(tableCount) > 0) {
    const count = Math.min(Number(tableCount), list.length);
    for (let t = 0; t < count; t++) {
      groups.push({ name: `${t + 1}테이블`, members: [] });
    }
    list.forEach((person, idx) => {
      groups[idx % count].members.push(person);
    });
  } else {
    const size = Math.max(1, Number(perTable) || 4);
    for (let i = 0, t = 0; i < list.length; i += size, t++) {
      groups.push({
        name: `${t + 1}테이블`,
        members: list.slice(i, i + size),
      });
    }
  }
  return groups;
}

function getRoute(req) {
  if (Array.isArray(req.query?.route)) {
    return req.query.route.join("/").replace(/^\/+|\/+$/g, "");
  }
  if (typeof req.query?.route === "string" && req.query.route) {
    return req.query.route.replace(/^\/+|\/+$/g, "");
  }
  const rawUrl = req.url || "";
  const pathname = rawUrl.split("?")[0];
  return pathname.replace(/^\/api\/?/, "").replace(/^\/+|\/+$/g, "");
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  try {
    const cfg = getConfig();
    const route = getRoute(req);
    const body = parseBody(req);

    if (route === "login" && req.method === "POST") {
      if (!cfg.adminPassword) {
        return res.status(500).json({ error: "Vercel 환경변수에 ADMIN_PASSWORD가 없습니다." });
      }
      if (String(body.password || "") !== String(cfg.adminPassword)) {
        return res.status(401).json({ error: "비밀번호가 올바르지 않습니다." });
      }
      return res.status(200).json({ ok: true, token: createToken(cfg.adminPassword) });
    }

    const { state, sha } = await readStateFromGitHub(cfg);

    if (state.running && state.endsAt && Date.now() >= Number(state.endsAt)) {
      const intervalMin = Math.max(1, Number(state.interval) || 30);
      state.groups = buildGroups(state.participants, state.tableCount, state.perTable);
      state.endsAt = Date.now() + intervalMin * 60 * 1000;
      await writeStateToGitHub(cfg, state, sha);
      const refreshed = await readStateFromGitHub(cfg);
      state.groups = refreshed.state.groups;
      state.endsAt = refreshed.state.endsAt;
    }

    if ((route === "" || route === "state") && req.method === "GET") {
      return res.status(200).json(state);
    }

    const protectedRoutes = new Set([
      "participant/add",
      "participant/remove",
      "layout",
      "interval",
      "shuffle",
      "participants/clear",
    ]);

    if (protectedRoutes.has(route) && !isAuthorized(req, cfg.adminPassword)) {
      return res.status(401).json({ error: "운영자 로그인이 필요합니다." });
    }

    let nextState = { ...state };
    let shouldWrite = false;

    if (route === "participant/add" && req.method === "POST") {
      const name = String(body.name || "").trim();
      if (!name) return res.status(400).json({ error: "참석자 이름을 입력해 주세요." });
      nextState.participants = [...state.participants, name];
      shouldWrite = true;
    } else if (route === "participant/remove" && req.method === "POST") {
      const idx = Number(body.index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= state.participants.length) {
        return res.status(400).json({ error: "잘못된 참석자 위치입니다." });
      }
      nextState.participants = state.participants.filter((_, i) => i !== idx);
      shouldWrite = true;
    } else if (route === "layout" && req.method === "POST") {
      const rawCount = body.tableCount;
      const parsedCount =
        rawCount === "" || rawCount === null || rawCount === undefined ? 0 : Math.max(0, Number(rawCount) || 0);
      const parsedPerTable = Math.max(1, Math.min(50, Number(body.perTable) || 4));
      nextState.tableCount = parsedCount;
      nextState.perTable = parsedPerTable;
      shouldWrite = true;
    } else if (route === "interval" && req.method === "POST") {
      const interval = Math.max(1, Math.min(600, Number(body.interval) || 30));
      nextState.interval = interval;
      if (state.running) {
        nextState.endsAt = Date.now() + interval * 60 * 1000;
      }
      shouldWrite = true;
    } else if (route === "shuffle" && req.method === "POST") {
      const intervalMin = Math.max(1, Number(state.interval) || 30);
      nextState.groups = buildGroups(state.participants, state.tableCount, state.perTable);
      nextState.running = true;
      nextState.endsAt = Date.now() + intervalMin * 60 * 1000;
      shouldWrite = true;
    } else if (route === "participants/clear" && req.method === "POST") {
      nextState.participants = [];
      nextState.groups = [];
      nextState.running = false;
      nextState.endsAt = null;
      shouldWrite = true;
    } else {
      return res.status(404).json({ error: "지원하지 않는 요청 경로입니다." });
    }

    if (shouldWrite) {
      await writeStateToGitHub(cfg, nextState, sha);
    }

    return res.status(200).json(nextState);
  } catch (err) {
    return res.status(500).json({ error: err?.message || "서버 오류가 발생했습니다." });
  }
}
