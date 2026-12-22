import { render, screen } from '@testing-library/react';
import { Form } from 'antd';
import { describe, expect, it, vi } from 'vitest';
import { AgenticToolConfigForm } from './AgenticToolConfigForm';

vi.mock('../ModelSelector', () => ({
  ModelSelector: () => <div data-testid="model-selector" />,
}));
vi.mock('../PermissionModeSelector', () => ({
  CODEX_APPROVAL_POLICIES: [],
  CODEX_SANDBOX_MODES: [],
  PermissionModeSelector: () => <div data-testid="permission-selector" />,
}));
vi.mock('../CodexNetworkAccessToggle', () => ({
  CodexNetworkAccessToggle: () => <div data-testid="network-toggle" />,
}));
vi.mock('../EffortSelector', () => ({
  EffortSelector: ({
    levels,
    allowInherited,
  }: {
    levels?: readonly string[];
    allowInherited?: boolean;
  }) => (
    <div data-testid="effort-selector">
      {levels?.join(',')}|{allowInherited ? 'inherited' : 'fixed'}
    </div>
  ),
}));

function renderForm(agenticTool: 'codex' | 'gemini' | 'opencode') {
  render(
    <Form>
      <AgenticToolConfigForm agenticTool={agenticTool} />
    </Form>
  );
}

describe('AgenticToolConfigForm reasoning effort', () => {
  it.each(['codex'] as const)(
    'renders the exact five effort levels for %s with inherited runtime configuration',
    (agenticTool) => {
      renderForm(agenticTool);
      expect(screen.getByTestId('effort-selector').textContent).toBe(
        'low,medium,high,xhigh,max|inherited'
      );
    }
  );
});
