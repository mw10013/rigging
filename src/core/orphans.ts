/**
 * An integration run's workerd outlives a test process that dies mid-run: Alchemy's sidecar,
 * workerd's parent, exits without stopping it, so it holds its ports with pid 1 as its parent, or,
 * in a systemd session, the user manager, a child subreaper.
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

export interface Orphan {
  readonly pid: number;
  readonly command: string;
}

const STOP_GRACE = Duration.seconds(3);
const STOP_POLL = Duration.millis(100);

const output = (program: string, args: readonly string[]) => {
  try {
    return execFileSync(program, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    // Read as "", a missing program would hide every orphan.
    if (Predicate.hasProperty(error, "code") && error.code === "ENOENT")
      throw new Error(
        `${program} is not on PATH; rigging needs ps and lsof (on Arch: pacman -S lsof)`,
        { cause: error },
      );
    // `lsof` exits 1 when some pid has gone, and still prints the rest.
    return Predicate.hasProperty(error, "stdout") &&
      Predicate.isString(error.stdout)
      ? error.stdout
      : "";
  }
};

interface Process {
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
}

export const parseProcesses = (text: string): readonly Process[] =>
  Array.getSomes(
    text.split("\n").map((line) => {
      const fields =
        /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<command>.+?)\s*$/u.exec(
          line,
        )?.groups;
      return Option.all({
        pid: Option.map(Option.fromUndefinedOr(fields?.pid), Number),
        ppid: Option.map(Option.fromUndefinedOr(fields?.ppid), Number),
        command: Option.fromUndefinedOr(fields?.command),
      });
    }),
  );

export const parseCwds = (text: string) => {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined)
      cwds.set(pid, line.slice(1));
  }
  return cwds;
};

/** The processes whose parent is pid 1 or a systemd manager, which adopts what its descendants orphan. */
export const orphaned = (processes: readonly Process[]) => {
  const commands = new Map(processes.map(({ pid, command }) => [pid, command]));
  return processes.filter(
    ({ ppid }) =>
      ppid === 1 || path.basename(commands.get(ppid) ?? "") === "systemd",
  );
};

export const isWithin = (cwd: string, directory: string) =>
  cwd === directory || cwd.startsWith(`${directory}${path.sep}`);

const readCwd = Option.liftThrowable((link: string) => fs.readlinkSync(link));

/** Linux reads `/proc/<pid>/cwd`, since Arch has no `lsof` by default. */
const cwdsOf = (pids: readonly number[]) => {
  if (process.platform !== "linux")
    return parseCwds(
      output("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")]),
    );
  return new Map(
    Array.getSomes(
      pids.map((pid) =>
        Option.map(
          readCwd(`/proc/${String(pid)}/cwd`),
          (cwd) => [pid, cwd] as const,
        ),
      ),
    ),
  );
};

/** The roots and every process below them, since stopping a wrapper such as `sh` or `pnpm` leaves its children running. */
const withDescendants = (
  roots: readonly Process[],
  processes: readonly Process[],
): readonly Orphan[] => {
  const children = new Map<number, Process[]>();
  for (const entry of processes)
    children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), entry]);
  const found = [...roots];
  for (const { pid } of found) found.push(...(children.get(pid) ?? []));
  return found.map(({ pid, command }) => ({ pid, command }));
};

export const orphansIn = (directory: string): readonly Orphan[] => {
  const root = fs.realpathSync(directory);
  const processes = parseProcesses(
    output("ps", ["-A", "-o", "pid=,ppid=,comm="]),
  );
  const parentless = orphaned(processes);
  if (parentless.length === 0) return [];
  const cwds = cwdsOf(parentless.map(({ pid }) => pid));
  return withDescendants(
    parentless.filter(({ pid }) => {
      const cwd = cwds.get(pid);
      return cwd !== undefined && isWithin(cwd, root);
    }),
    processes,
  );
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch (error) {
    if (!Predicate.hasProperty(error, "code") || error.code !== "ESRCH")
      throw error;
  }
};

export const stopOrphans = (orphans: readonly Orphan[]) => {
  for (const { pid } of orphans) signal(pid, "SIGTERM");
  const deadline = performance.now() + Duration.toMillis(STOP_GRACE);
  let running = orphans.filter(({ pid }) => alive(pid));
  while (running.length > 0 && performance.now() < deadline) {
    Atomics.wait(
      new Int32Array(new SharedArrayBuffer(4)),
      0,
      0,
      Duration.toMillis(STOP_POLL),
    );
    running = running.filter(({ pid }) => alive(pid));
  }
  for (const { pid } of running) signal(pid, "SIGKILL");
};

export const describeOrphan = ({ pid, command }: Orphan) =>
  `pid ${String(pid)} (${path.basename(command)})`;
