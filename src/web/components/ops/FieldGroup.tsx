import type { ReactNode } from 'react';

/**
 * Field layout for a button group such as Segmented. Field renders a <label>, which
 * would forward a click on its text to the group's first button and change the value.
 */
export function FieldGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      {children}
    </div>
  );
}
