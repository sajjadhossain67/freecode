import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import { CommandExecutionRecord } from '../types';

export interface RunCommandOptions {
  command: string;
  cwd: string;
  shell?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  redact?: (text: string) => string;
  onOutput?: (record: CommandExecutionRecord) => void;
}

interface ActiveProcess {
  record: CommandExecutionRecord;
  child: childProcess.ChildProcess;
  timer?: NodeJS.Timeout;
  resolveDone: (rec: CommandExecutionRecord) => void;
}

export function resolveDefaultShell(preferred?: string): { executable: string; args: (cmd: string) => string[]; label: string } {
  if (preferred) {
    const lower = preferred.toLowerCase();
    if (lower.includes('pwsh') || lower.includes('powershell')) {
      return {
        executable: preferred,
        args: (cmd) => ['-NoProfile', '-NonInteractive', '-Command', cmd],
        label: preferred,
      };
    }
    if (lower.includes('cmd')) {
      return {
        executable: preferred,
        args: (cmd) => ['/d', '/s', '/c', cmd],
        label: preferred,
      };
    }
    return {
      executable: preferred,
      args: (cmd) => ['-c', cmd],
      label: preferred,
    };
  }

  if (process.platform === 'win32') {
    return {
      executable: 'powershell.exe',
      args: (cmd) => ['-NoProfile', '-NonInteractive', '-Command', cmd],
      label: 'powershell.exe',
    };
  }
  return {
    executable: '/bin/sh',
    args: (cmd) => ['-c', cmd],
    label: '/bin/sh',
  };
}

/**
 * Executes and tracks shell commands separately from model streams.
 * Supports bounded output, timeouts, Windows process-tree termination via taskkill,
 * and accurate reporting of whether termination succeeded.
 */
export class CommandRunner {
  private readonly records = new Map<string, CommandExecutionRecord>();
  private readonly active = new Map<string, ActiveProcess>();

  public getRecord(id: string): CommandExecutionRecord | undefined {
    return this.records.get(id);
  }

  public listRecords(): CommandExecutionRecord[] {
    return Array.from(this.records.values());
  }

  public hasRunningCommands(): boolean {
    return this.active.size > 0;
  }

  public getRunningCommandIds(): string[] {
    return Array.from(this.active.keys());
  }

  public run(opts: RunCommandOptions): Promise<CommandExecutionRecord> {
    const id = `cmd_${crypto.randomBytes(5).toString('hex')}`;
    const shellSpec = resolveDefaultShell(opts.shell);

    const record: CommandExecutionRecord = {
      id,
      command: opts.command,
      shell: shellSpec.label,
      cwd: opts.cwd,
      status: 'running',
      output: '',
      truncated: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      cancelled: false,
      startedAt: Date.now(),
    };
    this.records.set(id, record);

    return new Promise((resolve) => {
      let child: childProcess.ChildProcess;
      try {
        child = childProcess.spawn(shellSpec.executable, shellSpec.args(opts.command), {
          cwd: opts.cwd,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (err) {
        record.status = 'failed';
        record.output = `Failed to spawn shell "${shellSpec.executable}": ${
          err instanceof Error ? err.message : String(err)
        }`;
        record.finishedAt = Date.now();
        resolve(record);
        return;
      }

      const activeEntry: ActiveProcess = {
        record,
        child,
        resolveDone: resolve,
      };
      this.active.set(id, activeEntry);

      let outputBytes = 0;
      const appendChunk = (chunk: Buffer | string) => {
        const raw = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        const safe = opts.redact ? opts.redact(raw) : raw;
        const byteLen = Buffer.byteLength(safe, 'utf8');
        if (outputBytes + byteLen <= opts.maxOutputBytes) {
          record.output += safe;
          outputBytes += byteLen;
        } else if (!record.truncated) {
          const remaining = Math.max(0, opts.maxOutputBytes - outputBytes);
          if (remaining > 0) {
            record.output += Buffer.from(safe, 'utf8').subarray(0, remaining).toString('utf8');
            outputBytes = opts.maxOutputBytes;
          }
          record.truncated = true;
          record.output += '\n...[output truncated at configured byte limit]';
        }
        opts.onOutput?.({ ...record });
      };

      child.stdout?.on('data', appendChunk);
      child.stderr?.on('data', appendChunk);

      let settled = false;
      const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        if (activeEntry.timer) {
          clearTimeout(activeEntry.timer);
        }
        this.active.delete(id);
        record.exitCode = code;
        record.signal = signal;
        record.finishedAt = Date.now();
        if (record.cancelled) {
          record.status = 'cancelled';
          record.terminationConfirmed = true;
        } else if (record.timedOut) {
          record.status = 'timed_out';
          record.terminationConfirmed = true;
        } else if (code === 0) {
          record.status = 'completed';
        } else {
          record.status = 'failed';
        }
        opts.onOutput?.({ ...record });
        resolve(record);
      };

      if (opts.timeoutMs > 0) {
        activeEntry.timer = setTimeout(() => {
          record.timedOut = true;
          void this.killProcessTree(child).then((killed) => {
            record.terminationConfirmed = killed;
            if (!settled) {
              finalize(null, 'SIGKILL');
            }
          });
        }, opts.timeoutMs);
      }

      child.on('error', (err) => {
        appendChunk(`\nProcess error: ${err.message}`);
        finalize(null, null);
      });

      child.on('close', (code, signal) => {
        finalize(code, signal);
      });
    });
  }

  public async stopCommand(id: string): Promise<{ found: boolean; terminated: boolean; record?: CommandExecutionRecord }> {
    const activeEntry = this.active.get(id);
    if (!activeEntry) {
      return { found: false, terminated: false, record: this.records.get(id) };
    }
    activeEntry.record.cancelled = true;
    const terminated = await this.killProcessTree(activeEntry.child);
    activeEntry.record.terminationConfirmed = terminated;
    // Wait briefly for close event so record settles cleanly
    await new Promise((r) => setTimeout(r, 150));
    if (this.active.has(id)) {
      activeEntry.record.status = 'cancelled';
      activeEntry.record.finishedAt = Date.now();
      this.active.delete(id);
      activeEntry.resolveDone(activeEntry.record);
    }
    return { found: true, terminated, record: activeEntry.record };
  }

  public async stopAll(): Promise<Array<{ id: string; terminated: boolean; command: string }>> {
    const ids = Array.from(this.active.keys());
    const results: Array<{ id: string; terminated: boolean; command: string }> = [];
    for (const id of ids) {
      const cmd = this.records.get(id)?.command ?? '';
      const res = await this.stopCommand(id);
      results.push({ id, terminated: res.terminated, command: cmd });
    }
    return results;
  }

  private async killProcessTree(child: childProcess.ChildProcess): Promise<boolean> {
    const pid = child.pid;
    if (!pid) {
      return true;
    }
    if (child.exitCode !== null || child.killed) {
      return true;
    }

    if (process.platform === 'win32') {
      return new Promise((resolve) => {
        const killer = childProcess.spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
        });
        killer.on('close', (code) => {
          // 0 = terminated, 128 = process already exited
          resolve(code === 0 || code === 128 || child.exitCode !== null);
        });
        killer.on('error', () => {
          try {
            child.kill('SIGKILL');
            resolve(true);
          } catch {
            resolve(false);
          }
        });
      });
    }

    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    await new Promise((r) => setTimeout(r, 250));
    if (child.exitCode !== null) {
      return true;
    }
    try {
      process.kill(-pid, 'SIGKILL');
      return true;
    } catch {
      try {
        return child.kill('SIGKILL');
      } catch {
        return child.exitCode !== null;
      }
    }
  }
}
