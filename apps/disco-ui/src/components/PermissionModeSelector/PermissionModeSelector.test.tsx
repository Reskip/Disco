import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getPermissionModeLabel, PermissionModeSelector } from './PermissionModeSelector';

describe('getPermissionModeLabel', () => {
  it('maps codex modes to human labels', () => {
    expect(getPermissionModeLabel('codex', 'allow-all')).toBe('Never ask');
  });
});

describe('PermissionModeSelector', () => {
  it('shows the human label (not the raw value) in the closed control', () => {
    render(<PermissionModeSelector agentic_tool="codex" value="auto" />);
    expect(screen.getByText('On request')).toBeInTheDocument();
  });

  it('renders rich option rows with the raw value and orders bypass last', () => {
    const onChange = vi.fn();
    render(<PermissionModeSelector agentic_tool="codex" value="ask" onChange={onChange} />);
    // Open the dropdown.
    fireEvent.mouseDown(screen.getByRole('combobox'));
    const listbox = screen.getByRole('listbox');
    const options = within(listbox).getAllByRole('option');
    // Bypass (most autonomous) is always last.
    expect(options[options.length - 1]).toHaveTextContent('Never ask');
    // The raw config value is surfaced for power users.
    expect(within(listbox).getByText('allow-all')).toBeInTheDocument();
    // Two-part description formula is present.
    expect(within(listbox).getByText(/isolated environments only/)).toBeInTheDocument();
  });
});
