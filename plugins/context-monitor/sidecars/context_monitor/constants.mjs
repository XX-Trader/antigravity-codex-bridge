import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT_DIR = resolve(__dirname, '..', '..');

export const DEFAULT_CONTEXT_GUARD = Object.freeze({
  enabled: true,
  mode: 'advisory',
  warn_tokens: 300000,
  critical_tokens: 420000,
  warn_tool_rounds: 45,
  checkpoint_triggers_critical: true,
  stop_auto_handoff: false
});

export const DEFAULT_HANDOFF = Object.freeze({
  archive_old_conversation: true,
  block_on_active_tasks: true,
  title_suffix_style: 'hash',
  inherit_model: true
});

export const DEFAULT_DIFF_REVIEW = Object.freeze({
  mode: 'auto',
  min_changed_lines: 40,
  min_changed_files: 3,
  complex_min_changed_lines: 150,
  complex_min_changed_files: 5,
  prefer_reviewer: 'auto'
});

