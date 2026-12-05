import { AgentMode, PermissionSettings } from '../types';

export type ToolCategory = 'read' | 'write' | 'command';

export interface PermissionDecision {
  allowed: boolean;
  requiresApproval: boolean;
  category: ToolCategory;
  reason?: string;
}

export interface ApprovalRequest {
  toolName: string;
  category: ToolCategory;
  summary: string;
  affectedPaths: string[];
  proposalId?: string;
  diffText?: string;
  commandDetails?: {
    command: string;
    shell: string;
    cwd: string;
    localOnlyNetworkNote: string;
  };
}

export type ApprovalHandler = (request: ApprovalRequest) => Promise<{
  approved: boolean;
  reason?: string;
}>;

const READ_ONLY_TOOLS = new Set([
  'read_architecture',
  'list_files',
  'search_text',
  'read_file',
  'read_diagnostics',
  'read_command_result',
  'inspect_git_changes',
]);

const WRITE_TOOLS = new Set([
  'propose_edit',
  'apply_edit',
  'apply_multi_edit',
  'create_file',
  'rename_file',
  'delete_file',
]);

const COMMAND_TOOLS = new Set(['run_command']);

export function classifyTool(toolName: string): ToolCategory | 'unknown' {
  if (READ_ONLY_TOOLS.has(toolName)) return 'read';
  if (WRITE_TOOLS.has(toolName)) return 'write';
  if (COMMAND_TOOLS.has(toolName)) return 'command';
  return 'unknown';
}

/**
 * Enforces mode rules, Workspace Trust, and approval gates in the extension host.
 * Text from source files, command output, diagnostics, or model responses is data only
 * and can never grant or escalate permissions here.
 */
export class PermissionManager {
  public evaluate(toolName: string, settings: PermissionSettings): PermissionDecision {
    const category = classifyTool(toolName);
    if (category === 'unknown') {
      return {
        allowed: false,
        requiresApproval: false,
        category: 'write',
        reason: `Unknown tool "${toolName}" is not permitted.`,
      };
    }

    if (category === 'read') {
      return {
        allowed: true,
        requiresApproval: !settings.autoApproveReadOnly,
        category: 'read',
      };
    }

    // Write and command tools are strictly rejected in Ask and Plan modes
    if (settings.mode === 'ask' || settings.mode === 'plan') {
      return {
        allowed: false,
        requiresApproval: false,
        category,
        reason: `Tool "${toolName}" (${category}) is blocked in ${settings.mode.toUpperCase()} mode. Switch to Agent mode to allow file edits or terminal commands.`,
      };
    }

    // Workspace Trust enforcement
    if (!settings.workspaceTrusted) {
      return {
        allowed: false,
        requiresApproval: false,
        category,
        reason: `Tool "${toolName}" is blocked because the current workspace is not trusted (VS Code Workspace Trust).`,
      };
    }

    if (category === 'write') {
      // propose_edit itself does not mutate disk, only creates a preview proposal,
      // while apply_edit / create / rename / delete mutate the workspace and require approval unless autoApproveEdits is enabled.
      if (toolName === 'propose_edit') {
        return {
          allowed: true,
          requiresApproval: false,
          category: 'write',
        };
      }
      return {
        allowed: true,
        requiresApproval: !settings.autoApproveEdits,
        category: 'write',
      };
    }

    // Command execution
    return {
      allowed: true,
      requiresApproval: !settings.autoApproveCommands,
      category: 'command',
    };
  }

  public getAllowedToolNames(mode: AgentMode, workspaceTrusted: boolean): string[] {
    if (mode === 'ask' || mode === 'plan' || !workspaceTrusted) {
      return Array.from(READ_ONLY_TOOLS);
    }
    return [
      ...Array.from(READ_ONLY_TOOLS),
      ...Array.from(WRITE_TOOLS),
      ...Array.from(COMMAND_TOOLS),
    ];
  }
}
