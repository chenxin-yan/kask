import { declareOutput, defineCommand } from "@crustjs/core";
import { cyan, dim, green, table } from "@crustjs/style";
import { z } from "zod";
import { getAgentCapability } from "../agents/capabilities";
import { defaultConfig, readConfig, updateConfig } from "../core/config";
import { KaskError } from "../core/errors";
import { getConfigPath, getKaskHome } from "../core/paths";
import { formatTerminalValue } from "../core/text";
import { isHostLikeSegment } from "../core/well-known-address";
import { PartialKaskConfigSchema } from "../schemas";
import type { KaskConfig } from "../types";

type Val = string | boolean | string[];

const OUT = declareOutput<Record<string, unknown>>();
const KEY_ARG = { name: "key", type: "string", required: true, description: "Config key" } as const;
const bad = (msg: string) => new KaskError("INVALID_ARGS", msg);

const KEYS = [
  "vaultDir",
  "agents.mode",
  "agents.pinned",
  "agents.disabled",
  "trust.mode",
  "trust.hosts",
  "trust.orgs",
  "trust.repos",
  "defaults.wholeRepoMode",
  "defaults.routerStrategy",
  "defaults.copy",
  "defaults.gitExclude",
] as const;

type Key = (typeof KEYS)[number];

const LIST_KEYS = new Set<Key>(KEYS.filter((k) => /pinned|disabled|hosts|orgs|repos/.test(k)));

const ENUMS: Partial<Record<Key, readonly string[]>> = {
  "agents.mode": ["auto", "pinned"],
  "trust.mode": ["open", "warn", "strict"],
  "defaults.wholeRepoMode": ["router", "flat"],
  "defaults.routerStrategy": ["generate", "upstream"],
};

function validHost(v: string) {
  if (!v || v.endsWith(":") || /[/?#\\\s@]/.test(v) || !isHostLikeSegment(v)) return false;

  const u = URL.parse(`https://${v}`);

  return Boolean(
    u?.pathname === "/" &&
    !u.search &&
    !u.hash &&
    !u.username &&
    !u.password &&
    !/^\.|\.\.|\.$/.test(u.hostname),
  );
}

function checkTrust(key: "trust.hosts" | "trust.orgs" | "trust.repos", item: string) {
  if (key === "trust.hosts") {
    if (!validHost(item)) throw bad(`Invalid trust.hosts entry "${item}".`);

    return;
  }

  const segs = !item.includes("://") && !/[?#\\\s]/.test(item) ? item.split("/") : [];
  const min = key === "trust.orgs" ? 2 : 3;

  const u =
    key === "trust.repos" && /^https?:\/\//i.test(item) && !/\s/.test(item)
      ? URL.parse(item)
      : null;

  if (
    (segs.length >= min && segs.every(Boolean) && validHost(segs[0] ?? "")) ||
    (u && !u.username && !u.password && validHost(u.host))
  )
    return;

  const hint =
    segs.length >= min - 1 && segs.every(Boolean) && !validHost(segs[0] ?? "")
      ? `github.com/${item}`
      : key === "trust.orgs"
        ? "github.com/vercel-labs"
        : "github.com/owner/repo";

  throw bad(`Invalid ${key} entry "${item}" (example: "${hint}").`);
}

function parseValue(key: Key, vals: ReadonlyArray<string>) {
  if (LIST_KEYS.has(key)) {
    const items = [
      ...new Set(
        vals
          .flatMap((v) => v.split(","))
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];

    if (vals.length > 0 && items.length === 0)
      throw bad(`Specify a value for "${key}", or pass \`--empty\`.`);

    for (const item of items) {
      if (key.startsWith("agents.")) {
        if (!getAgentCapability(item)) throw bad(`Unknown agent ID "${item}".`);
      } else checkTrust(key as "trust.hosts" | "trust.orgs" | "trust.repos", item);
    }

    return key.startsWith("agents.") ? items.sort() : items;
  }

  if (vals.length !== 1 || vals[0] === undefined)
    throw bad(`Expected a single value for "${key}".`);

  const raw = vals[0].trim();
  const allowed = ENUMS[key];

  if (allowed) {
    if (!allowed.includes(raw))
      throw bad(`Invalid "${raw}" for "${key}". Expected: ${allowed.join(", ")}.`);

    return raw;
  }

  if (raw === "true" || raw === "false") return raw === "true";

  throw bad(`Invalid "${raw}" for "${key}". Expected "true" or "false".`);
}

function resolveKey(raw: string, writable = false) {
  if (!(KEYS as readonly string[]).includes(raw)) throw bad(`Unknown config key "${raw}".`);

  if (writable && raw === "vaultDir")
    throw bad('Config key "vaultDir" is read-only (controlled by KASK_HOME).');

  return raw as Key;
}

function readKey(cfg: KaskConfig, key: Key) {
  if (key === "vaultDir") return getKaskHome();

  const [sec, field] = key.split(".") as ["agents" | "trust" | "defaults", string];

  return (cfg[sec] as Record<string, Val>)[field]!;
}

function writeKey(cfg: KaskConfig, key: Key, val: Val) {
  const [sec, field] = key.split(".") as ["agents" | "trust" | "defaults", string];

  const next = { ...cfg[sec], [field]: Array.isArray(val) ? [...val] : val } as Record<
    string,
    unknown
  >;

  if (key === "agents.pinned" || key === "agents.disabled") {
    const other = key === "agents.pinned" ? "disabled" : "pinned";
    const set = new Set(val as string[]);

    next[other] = cfg.agents[other].filter((id) => !set.has(id));
  }

  return { ...cfg, [sec]: next } as KaskConfig;
}

const same = (a: Val, b: Val) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((v, i) => v === b[i])
    : a === b;

const plain = (v: Val) =>
  typeof v === "boolean"
    ? String(v)
    : Array.isArray(v)
      ? v.map(formatTerminalValue).join(", ")
      : formatTerminalValue(v);

const disp = (v: Val) => (Array.isArray(v) && v.length === 0 ? dim("(empty)") : plain(v));

const entryOf = (key: Key, value: Val, defs: KaskConfig) => ({
  key,
  value,
  isDefault: same(value, readKey(defs, key)),
  ...(key === "vaultDir" ? { readOnly: true } : {}),
});

async function runList(stdout: (line: string) => void) {
  const [config, defs] = [await readConfig(), defaultConfig()];

  const entries = KEYS.map((key) => entryOf(key, readKey(config, key), defs));

  stdout(
    table(
      ["Key", "Value", "Source"],
      entries.map((e) => [
        cyan(e.key),
        disp(e.value),
        e.readOnly ? dim("read-only") : e.isDefault ? dim("default") : green("custom"),
      ]),
      { border: false },
    ),
  );

  return { path: getConfigPath(), config: { ...config, vaultDir: getKaskHome() }, entries };
}

async function saveKey(key: Key, next: Val, verb: string, stdout: (line: string) => void) {
  const value = readKey(await updateConfig((c) => writeKey(c, key, next)), key);

  stdout(`${green(verb)} ${cyan(key)} = ${disp(value)}`);

  return { key, value };
}

const VALS_ARG = {
  name: "values",
  type: "string",
  variadic: true,
  description: "Value(s)",
} as const;

export const configCommand = defineCommand(
  "config",
  { description: "Inspect and update settings in ~/.kask/config.json" },
  (cmd) =>
    cmd
      .add(
        defineCommand("list", { aliases: ["ls"], description: "List all settings" }, (s) =>
          s.output(OUT).action(({ stdout }) => runList(stdout)),
        ),
        defineCommand("get", { description: "Read a setting" }, (s) =>
          s
            .args(KEY_ARG)
            .output(OUT)
            .action(async ({ args, stdout }) => {
              const key = resolveKey(args.key);

              const value = readKey(await readConfig(), key);

              stdout(plain(value));

              return entryOf(key, value, defaultConfig());
            }),
        ),
        defineCommand("set", { description: "Update a setting" }, (s) =>
          s
            .args(KEY_ARG, VALS_ARG)
            .flags({ empty: { type: "boolean", aliases: ["clear"], description: "Clear list" } })
            .output(OUT)
            .action(({ args, flags, stdout }) => {
              const key = resolveKey(args.key, true);

              if (flags.empty && !LIST_KEYS.has(key))
                throw bad(`\`--empty\` is only for list keys; "${key}" is not a list.`);

              if (flags.empty && args.values.length > 0)
                throw bad("Cannot combine values with `--empty`.");

              if (!flags.empty && args.values.length === 0)
                throw bad(`Specify a value for "${key}".`);

              const next = parseValue(key, flags.empty ? [] : args.values);

              return saveKey(key, next, "Updated", stdout);
            }),
        ),
        defineCommand("unset", { description: "Reset a setting to default" }, (s) =>
          s
            .args(KEY_ARG)
            .output(OUT)
            .action(({ args, stdout }) => {
              const key = resolveKey(args.key, true);

              return saveKey(key, readKey(defaultConfig(), key), "Reset", stdout);
            }),
        ),
        defineCommand("path", { description: "Print config.json path" }, (s) =>
          s.output(OUT).action(({ stdout }) => {
            const path = getConfigPath();

            stdout(formatTerminalValue(path));

            return { path };
          }),
        ),
        defineCommand("schema", { description: "Print config.json JSON Schema" }, (s) =>
          s.output(OUT).action(({ stdout }) => {
            const schema = z.toJSONSchema(PartialKaskConfigSchema, { io: "input" });

            stdout(JSON.stringify(schema, null, 2));

            return schema;
          }),
        ),
      )
      .output(OUT)
      .action(({ stdout }) => runList(stdout)),
);
