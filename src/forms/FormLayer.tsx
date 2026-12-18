// SPDX-License-Identifier: GPL-3.0-or-later
// Fillable fields over a page in Read mode. Each control sits on its widget
// and stays see-through, so the page's own rendering of the value shows,
// until it is being edited (or a committed value is still rendering). Tab
// and Shift+Tab move through fields in reading order across pages; every
// committed value is one undoable engine edit.
import { useState, type CSSProperties, type KeyboardEvent } from "react";
import { focusQuietly } from "../app/focus";
import { cx } from "../components/controls";
import { pageEdits } from "../document/pageEdits";
import type { DocumentInfo, FormField } from "../lib/api/types";
import { useSettings } from "../stores/settings";
import { usePageData } from "../viewer/documentData";
import { pagePx, rectStyle } from "../viewer/textLayout";
import { commitField, tabFromField } from "./actions";
import { boxLabel, displayValue, editFontSize, fitText, isFillable, pageTabStops, radioGroup, readingOrder, toggledValue } from "./fields";
import styles from "./Forms.module.css";

const NONE: FormField[] = [];

interface FieldProps {
  tabId: string;
  doc: DocumentInfo;
  page: number;
  field: FormField;
  /** False for radio buttons that aren't their group's tab stop. */
  tabStop: boolean;
  fields: readonly FormField[];
}

export function FormLayer({ tabId, doc, pageIndex }: { tabId: string; doc: DocumentInfo; pageIndex: number }) {
  const fields = usePageData(pageEdits(doc).fields, pageIndex) ?? NONE;
  const highlight = useSettings((state) => state.highlightFields);
  if (fields.length === 0) return null;
  const stops = new Set(pageTabStops(fields).map((field) => field.id));
  const ordered = fields.filter(isFillable).sort(readingOrder);
  return (
    <div className={cx(styles.layer, highlight && styles.highlight)} data-no-text-select>
      {ordered.map((field) => (
        <Field key={field.id} tabId={tabId} doc={doc} page={pageIndex} field={field} tabStop={stops.has(field.id)} fields={fields} />
      ))}
    </div>
  );
}

function Field(props: FieldProps) {
  switch (props.field.kind) {
    case "text":
      return <TextField {...props} />;
    case "checkbox":
    case "radio":
      return <BoxField {...props} />;
    case "combo":
    case "list":
      return <ChoiceField {...props} />;
    default:
      return null;
  }
}

function placement(field: FormField): CSSProperties {
  return { ...rectStyle(field.rect), fontSize: pagePx(editFontSize(field)) };
}

/** Tab and Shift+Tab leave the field for the next one, on any page. */
function onTab(event: KeyboardEvent, { tabId, doc, page, field }: FieldProps, before?: () => void) {
  if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return false;
  event.preventDefault();
  before?.();
  void tabFromField(tabId, doc, { page, id: field.id, groupId: field.groupId }, event.shiftKey);
  return true;
}

/**
 * The value committed last, until the field list shows it (or shows
 * something else, after an undo): the control stays opaque meanwhile, so
 * the page's old rendering doesn't flash through.
 */
function usePending(field: FormField) {
  const [pending, setPending] = useState<string | null>(null);
  const [seen, setSeen] = useState(field.value);
  if (seen !== field.value) {
    setSeen(field.value);
    setPending(null);
  }
  return [pending, setPending] as const;
}

function TextField(props: FieldProps) {
  const { doc, page, field } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = usePending(field);
  const value = draft ?? pending ?? field.value;
  const showing = draft !== null || pending !== null;

  const commit = () => {
    if (draft === null) return;
    const next = fitText(draft, field.maxLength);
    setDraft(null);
    if (next === field.value) return;
    setPending(next);
    void commitField(doc.docId, page, field.id, next).then((result) => {
      if (!result) setPending(null);
    });
  };

  const common = {
    "data-field": field.id,
    className: cx(styles.field, styles.text, showing && styles.editing, field.required && styles.required),
    style: placement(field),
    value,
    "aria-label": field.name,
    "aria-required": field.required || undefined,
    maxLength: field.maxLength && field.maxLength > 0 ? field.maxLength : undefined,
    spellCheck: false,
    onFocus: () => setDraft(field.value),
    onBlur: commit,
    onChange: (event: { target: { value: string } }) => setDraft(event.target.value),
    onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (onTab(event, props, commit)) return;
      if (event.key === "Escape" && draft !== null && draft !== field.value) {
        // First Esc drops the change; the next leaves the field.
        event.preventDefault();
        event.stopPropagation();
        setDraft(field.value);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        focusQuietly(event.currentTarget.closest<HTMLElement>("[data-viewer]"));
      } else if (event.key === "Enter" && (!field.multiline || event.ctrlKey)) {
        event.preventDefault();
        commit();
        setDraft(fitText(draft ?? field.value, field.maxLength));
      }
    },
  };
  return field.multiline ? <textarea {...common} /> : <input type="text" {...common} />;
}

function BoxField(props: FieldProps) {
  const { doc, page, field, fields, tabStop } = props;
  const radio = field.kind === "radio";
  const select = (target: FormField) => {
    if (radio && target.checked) return;
    void commitField(doc.docId, page, target.id, toggledValue(target));
  };
  return (
    <button
      type="button"
      role={radio ? "radio" : "checkbox"}
      aria-checked={Boolean(field.checked)}
      aria-label={boxLabel(field, fields)}
      aria-required={field.required || undefined}
      data-field={field.id}
      tabIndex={tabStop ? 0 : -1}
      className={cx(styles.field, styles.box, radio && styles.radio, field.required && styles.required)}
      style={rectStyle(field.rect)}
      onClick={() => select(field)}
      onKeyDown={(event) => {
        if (onTab(event, props)) return;
        if (!radio || !field.groupId) return;
        const keys: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
        const step = keys[event.key];
        if (!step) return;
        event.preventDefault();
        const group = radioGroup(fields, field.groupId);
        const index = group.findIndex((member) => member.id === field.id);
        const next = group[(index + step + group.length) % group.length];
        if (!next) return;
        select(next);
        event.currentTarget.parentElement
          ?.querySelector<HTMLElement>(`[data-field="${CSS.escape(next.id)}"]`)
          ?.focus({ preventScroll: true });
      }}
    />
  );
}

function ChoiceField(props: FieldProps) {
  const { doc, page, field } = props;
  const [focused, setFocused] = useState(false);
  const [pending, setPending] = usePending(field);
  const value = pending ?? field.value;
  const list = field.kind === "list";
  // A value typed into an editable combo elsewhere still shows.
  const options =
    field.value && !field.options.some((option) => option.value === field.value)
      ? [{ value: field.value, label: displayValue(field) }, ...field.options]
      : field.options;
  return (
    <select
      data-field={field.id}
      aria-label={field.name}
      aria-required={field.required || undefined}
      className={cx(
        styles.field,
        styles.choice,
        list && styles.list,
        (focused || pending !== null) && styles.editing,
        field.required && styles.required,
      )}
      style={placement(field)}
      size={list ? Math.max(2, Math.min(options.length, Math.floor(field.rect.height / (editFontSize(field) * 1.25)))) : undefined}
      value={value}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(event) => {
        const next = event.target.value;
        if (next === field.value) return;
        setPending(next);
        void commitField(doc.docId, page, field.id, next).then((result) => {
          if (!result) setPending(null);
        });
      }}
      onKeyDown={(event) => {
        onTab(event, props);
      }}
    >
      {!list && !value && <option value="">{""}</option>}
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label || option.value}
        </option>
      ))}
    </select>
  );
}
