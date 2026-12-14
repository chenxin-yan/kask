import type { ReactNode } from "react";
import { AgentIcon, type AgentId } from "./agent-icons";
import { TreeIcon } from "./files";

interface Entry {
  term: string;
  detail: ReactNode;
}

interface TreeChild {
  name: string;
  note?: string;
  link?: boolean;
}

const mcpAgents: AgentId[] = ["claude-code", "codex", "cursor", "gemini-cli", "opencode"];

const arrowPaths = {
  down: ["M12 4v15", "m6 13 6 6 6-6"],
  both: ["M12 4v16", "m7 8.5 5-5 5 5", "m7 15.5 5 5 5-5"],
} as const;

function Figure({ caption, children }: { caption?: ReactNode; children: ReactNode }) {
  return (
    <figure className="not-prose @container/figure my-8">
      <div className="rounded-2xl border border-fd-border bg-fd-card p-2 sm:p-3">{children}</div>
      {caption ? (
        <figcaption className="mt-3 px-1 text-[13px] leading-5 text-pretty text-fd-muted-foreground">
          {caption}
        </figcaption>
      ) : null}
    </figure>
  );
}

function Node({
  title,
  meta,
  accent = false,
  children,
}: {
  title: ReactNode;
  meta?: ReactNode;
  accent?: boolean;
  children?: ReactNode;
}) {
  return (
    <div
      className={`@container rounded-xl border bg-fd-popover px-4 py-3.5 ${accent ? "border-fd-primary/35" : "border-fd-border"}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <p className="text-[13.5px] font-medium tracking-[-0.005em] text-fd-foreground">{title}</p>
        {meta ? <div className="text-xs text-fd-muted-foreground">{meta}</div> : null}
      </div>
      {children ? <div className="mt-2.5">{children}</div> : null}
    </div>
  );
}

function Entries({ items }: { items: Entry[] }) {
  return (
    <dl className="space-y-2 @lg:space-y-1.5">
      {items.map((item) => (
        <div
          key={item.term}
          className="@lg:grid @lg:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)] @lg:gap-x-4"
        >
          <dt className="font-mono text-xs leading-5 text-fd-foreground">{item.term}</dt>
          <dd className="text-[12.5px] leading-5 text-pretty text-fd-muted-foreground">
            {item.detail}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Detail({ children }: { children: ReactNode }) {
  return <p className="text-[12.5px] leading-5 text-pretty text-fd-muted-foreground">{children}</p>;
}

function Mono({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[0.92em] text-fd-foreground">{children}</code>;
}

function Tokens({ items }: { items: string[] }) {
  return (
    <ul className="flex flex-wrap gap-x-3.5 gap-y-1 font-mono text-xs leading-5 text-fd-foreground">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

function Connector({
  label,
  brand = false,
  direction = "down",
}: {
  label?: ReactNode;
  brand?: boolean;
  direction?: keyof typeof arrowPaths;
}) {
  return (
    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2.5 py-1.5">
      <span />
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={`size-4 ${brand ? "text-fd-primary" : "text-fd-muted-foreground/70"}`}
      >
        {arrowPaths[direction].map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
      {label ? (
        <span
          className={`font-mono text-[11.5px] ${brand ? "text-fd-primary" : "text-fd-muted-foreground"}`}
        >
          {label}
        </span>
      ) : (
        <span />
      )}
    </div>
  );
}

function Pair({ children }: { children: ReactNode }) {
  return <div className="grid gap-2 @md/figure:grid-cols-2">{children}</div>;
}

export function BeforeAfterDiagram() {
  return (
    <Figure
      caption={
        <>
          Think of <Mono>~/.kask/</Mono> as a shelf of books: saving a skill doesn&apos;t open it in
          every workspace. Each project checks out only the ones it needs.
        </>
      }
    >
      <div className="grid divide-y divide-fd-border @2xl/figure:grid-cols-2 @2xl/figure:divide-x @2xl/figure:divide-y-0">
        <div className="row-span-5 grid min-w-0 grid-rows-subgrid p-2 pb-4 @2xl/figure:pe-4 @2xl/figure:pb-2">
          <SideHeader label="Without kask" title="Every skill loads in every project" />
          <Node title={<Mono>~/.agents/skills/</Mono>} meta="40+ skills, all active">
            <Tokens items={["react", "rust", "ios", "sql", "figma", "motion", "…"]} />
          </Node>
          <Connector label="loaded everywhere" />
          <Node title="Every repo">
            <Detail>Noisy agent context, and one update changes every project.</Detail>
          </Node>
          <div className="grid pt-2">
            <Node title="Tool folders">
              <Detail>
                <Mono>.claude</Mono> <Mono>.cline</Mono> <Mono>.trae</Mono> left behind or dangling.
              </Detail>
            </Node>
          </div>
        </div>

        <div className="row-span-5 grid min-w-0 grid-rows-subgrid p-2 pt-4 @2xl/figure:ps-4 @2xl/figure:pt-2">
          <SideHeader label="With kask" title="Each project pins only what it uses" />
          <Node accent title={<Mono>~/.kask/</Mono>} meta="inactive until used">
            <Detail>Saved once, searchable from the CLI or over MCP.</Detail>
          </Node>
          <Connector brand label="kask use" />
          <Node title="Web app">
            <Detail>
              <Mono>web-design-guidelines</Mono>, pinned in <Mono>.agents/skills-lock.json</Mono>.
            </Detail>
          </Node>
          <div className="grid pt-2">
            <Node title="API service">
              <Detail>
                One <Mono>--pack</Mono> for <Mono>anthropics/skills</Mono>. Adapter folders only for
                installed tools.
              </Detail>
            </Node>
          </div>
        </div>
      </div>
    </Figure>
  );
}

function SideHeader({ label, title }: { label: string; title: string }) {
  return (
    <div className="px-1 pb-3">
      <p className="text-xs font-medium text-fd-muted-foreground">{label}</p>
      <p className="mt-0.5 text-[15px] font-semibold tracking-[-0.015em] text-balance text-fd-foreground">
        {title}
      </p>
    </div>
  );
}

export function ArchitectureDiagram() {
  return (
    <Figure
      caption={
        <>
          Vault writes never change active projects. Adapter folders are linked only when that agent
          is detected on your machine or pinned in <Mono>config.json</Mono>.
        </>
      }
    >
      <Node title="Sources" meta="Git hosts or local folders">
        <Tokens
          items={["owner/repo", "gitlab.com/acme/skills", "https://…/repo.git", "./local-skill"]}
        />
      </Node>
      <Connector brand label="kask add" />
      <Node accent title="Vault" meta={<Mono>~/.kask/</Mono>}>
        <Entries
          items={[
            { term: "store/trees/", detail: "Read-only skill snapshots, pinned by hash" },
            { term: "store/projections/", detail: "Router packs and manual-only wrappers" },
            { term: "vault-lock.json", detail: "Catalog of fetched repositories and digests" },
            { term: "config.json", detail: "Presets, trust policy, and adapter pins" },
          ]}
        />
      </Node>
      <Connector brand label="kask use" />
      <Node title="Project" meta={<Mono>&lt;repo&gt;/.agents/</Mono>}>
        <Entries
          items={[
            {
              term: "skills/",
              detail: (
                <>
                  Symlinks into the store, or copies with <Mono>--copy</Mono>
                </>
              ),
            },
            {
              term: "skills-lock.json",
              detail: (
                <>
                  Committed pins for <Mono>kask install --frozen</Mono>
                </>
              ),
            },
            {
              term: ".kask-state.json",
              detail: (
                <>
                  Local ownership state, listed in <Mono>.git/info/exclude</Mono>
                </>
              ),
            },
          ]}
        />
      </Node>
      <Connector />
      <Pair>
        <Node title="23 universal agents">
          <Detail>
            Read <Mono>.agents/skills/</Mono> directly. No extra folders.
          </Detail>
        </Node>
        <Node title="4 adapter-linked agents">
          <Detail>
            <Mono>.claude</Mono> <Mono>.cline</Mono> <Mono>.trae</Mono> <Mono>.continue</Mono>,
            linked only when detected or pinned.
          </Detail>
        </Node>
      </Pair>
    </Figure>
  );
}

export function ProjectionModesDiagram() {
  return (
    <Figure>
      <div className="grid divide-y divide-fd-border @3xl/figure:grid-cols-3 @3xl/figure:divide-x @3xl/figure:divide-y-0">
        <ModeColumn
          title="Flat"
          meta="default for one skill"
          command="kask use <repo>#<skill>"
          name=".agents/skills/<skill>"
          target="store/trees/sha256-…"
          description="Links straight to the snapshot and keeps the prompt picker and native invocation features."
        />
        <ModeColumn
          title="Router pack"
          meta="default for a whole repo"
          command="kask use <repo> --pack"
          name=".agents/skills/<pack>"
          target="store/projections/sha256-…"
          entries={[
            { name: "SKILL.md", note: "router index" },
            { name: "kask-skills/<member>", link: true },
          ]}
          description="One context entry for a whole multi-skill repo, with members linked underneath."
        />
        <ModeColumn
          title="Manual"
          meta="opt-in"
          command="kask use <repo>#<skill> --manual"
          name=".agents/skills/<skill>"
          target="store/projections/sha256-…"
          entries={[
            { name: "SKILL.md", note: "model invocation off" },
            { name: "agents/openai.yaml", note: "implicit off" },
            { name: "references/", link: true },
          ]}
          description="Runs only when you invoke it with / or $."
        />
      </div>
    </Figure>
  );
}

function ModeColumn({
  title,
  meta,
  command,
  name,
  target,
  entries,
  description,
}: {
  title: string;
  meta: string;
  command: string;
  name: string;
  target: string;
  entries?: TreeChild[];
  description: string;
}) {
  return (
    <div className="row-span-4 grid min-w-0 grid-rows-subgrid gap-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <p className="text-[15px] font-semibold tracking-[-0.015em] text-fd-foreground">{title}</p>
        <p className="text-xs text-fd-muted-foreground">{meta}</p>
      </div>
      <p className="flex font-mono text-xs leading-5 text-fd-foreground">
        <span className="w-[2ch] shrink-0 select-none text-fd-primary" aria-hidden="true">
          $
        </span>
        <code className="min-w-0">{command}</code>
      </p>
      <div className="rounded-lg border border-fd-border bg-fd-popover px-3 py-2.5 font-mono text-[11.5px] leading-5">
        <p className="flex items-center gap-1.5 text-fd-foreground">
          <TreeIcon kind="link" className="text-fd-primary" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
        </p>
        <p className="ps-5 text-fd-muted-foreground [overflow-wrap:anywhere]">
          <span className="sr-only">links to </span>
          <span aria-hidden="true">→ </span>
          {target}
        </p>
        {entries ? (
          <ul className="ms-[0.4rem] mt-1.5 border-s border-fd-border ps-3">
            {entries.map((entry) => (
              <li key={entry.name} className="flex min-w-0 items-baseline gap-2">
                <span className="text-fd-foreground">{entry.name}</span>
                {entry.link ? <span className="text-fd-muted-foreground">→ tree</span> : null}
                {entry.note ? (
                  <span className="ms-auto min-w-0 ps-2 text-end font-sans text-[11.5px] text-fd-muted-foreground">
                    {entry.note}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <p className="text-[12.5px] leading-5 text-pretty text-fd-muted-foreground">{description}</p>
    </div>
  );
}

export function McpBoundaryDiagram() {
  return (
    <Figure
      caption={
        <>
          Vault tools only read <Mono>~/.kask/</Mono>. Project tools resolve <Mono>projectDir</Mono>{" "}
          with <Mono>realpath</Mono> and reject anything outside an allowed root before touching
          disk.
        </>
      }
    >
      <Node
        title="Coding agent"
        meta={
          <span
            role="img"
            aria-label="Claude Code, Codex, Cursor, Gemini CLI, OpenCode"
            className="flex items-center gap-1.5"
          >
            {mcpAgents.map((id) => (
              <AgentIcon key={id} id={id} size={15} />
            ))}
          </span>
        }
      />
      <Connector brand direction="both" label="stdio JSON-RPC" />
      <Node accent title={<Mono>kask mcp</Mono>} meta="6 tools">
        <Entries
          items={[
            {
              term: "--allow-root <dir>",
              detail: (
                <>
                  Project roots the server may touch. Defaults to the launch <Mono>cwd</Mono>.
                </>
              ),
            },
            {
              term: "stdout",
              detail: "Clean JSON-RPC stream (logs and git output stay off stdout).",
            },
          ]}
        />
      </Node>
      <Connector />
      <Pair>
        <Node title="Vault tools" meta="read-only">
          <Tokens items={["vault_list", "vault_search", "vault_inspect"]} />
        </Node>
        <Node title="Project tools" meta="root-checked">
          <Tokens items={["project_status", "project_use", "project_unuse"]} />
          <p className="mt-2 text-[12.5px] leading-5 text-fd-muted-foreground">
            Outside a root: <Mono>BOUNDARY_VIOLATION</Mono>
          </p>
        </Node>
      </Pair>
    </Figure>
  );
}
