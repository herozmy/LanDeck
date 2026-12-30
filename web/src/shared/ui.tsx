import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/* Toasts: bottom-right, auto-dismiss; complements top banners. */
export interface Toast { id: number; text: string; kind: 'success' | 'error'; dismiss: () => void }
let toastSeq = 0;
export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, kind: Toast['kind'] = 'success') => {
    const id = ++toastSeq;
    const dismiss = () => setToasts(items => items.filter(item => item.id !== id));
    setToasts(items => [...items.slice(-3), { id, text, kind, dismiss }]);
  }, []);
  return { toasts, push };
}
function ToastMessage({ toast }: { toast: Toast }) {
  useEffect(() => {
    let timer: number;
    function schedule() {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(toast.dismiss, 5_000);
    }
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [toast]);
  return <p className={'toast ' + toast.kind} role="status">
    <span aria-hidden="true">{toast.kind === 'success' ? '✓' : '⚠'}</span> {toast.text}
  </p>;
}

export function Toasts({ toasts }: { toasts: Toast[] }) {
  if (!toasts.length) return null;
  return <div className="toasts" aria-live="polite">{toasts.map(toast =>
    <ToastMessage key={toast.id} toast={toast} />)}</div>;
}

/* Overflow (···) menu for secondary / dangerous actions. */
export interface MenuItem { label: string; danger?: boolean; disabled?: boolean; title?: string; run: () => void }
export function OverflowMenu({ label, items, text }: { label: string; items: MenuItem[]; text?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', esc); };
  }, [open ]);
  return <span className="overflow-menu" ref={ref}>
    <button type="button" className={text ? 'btn' : 'op-btn'} aria-label={label} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(value => !value)}>{text ?? '···'}</button>
    {open && <span className="overflow-items" role="menu">{items.map(item =>
      <button key={item.label} type="button" role="menuitem" disabled={item.disabled} title={item.title}
        className={'overflow-item' + (item.danger ? ' danger' : '')}
        onClick={() => { setOpen(false); item.run(); }}>{item.label}</button>)}</span>}
  </span>;
}

function useDialogFocus(close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useEffectEvent(close);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement;
    const controls = () => dialog.querySelectorAll<HTMLElement>('input:enabled, button:enabled');
    controls()[0]?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const focusedDialog = document.activeElement?.closest('[role="dialog"], dialog');
      if (focusedDialog && focusedDialog !== dialog) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        dismiss();
      } else if (event.key === 'Tab') {
        const items = controls();
        const first = items[0], last = items[items.length - 1];
        if (!dialog.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return ref;
}

/* Mobile bottom action sheet. Rendered only when a target is chosen. */
export function ActionSheet({ title, subtitle, children, close }: {
  title: string; subtitle?: string; children: ReactNode; close: () => void;
}) {
  const dialog = useDialogFocus(close);
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={dialog} className="action-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}>
      <div className="sheet-grab" aria-hidden="true" />
      <p className="sheet-title">{title}</p>
      {subtitle && <p className="sheet-sub">{subtitle}</p>}
      <div className="sheet-actions">{children}</div>
      <button type="button" className="sheet-btn" onClick={close}>取消</button>
    </div>
  </div>;
}

/* ⌘K command palette. */
export interface PaletteItem { id: string; label: string; hint: string; group: string; run: () => void }
export function CommandPalette({ items, loading, close }: {
  items: PaletteItem[]; loading?: boolean; close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const dialog = useDialogFocus(close);
  const q = query.trim().toLowerCase();
  const shown = items.filter(item => !q ||
    (item.label + ' ' + item.hint + ' ' + item.group).toLowerCase().includes(q)).slice(0, 30);
  const active = Math.min(index, Math.max(0, shown.length - 1));
  const activeID = shown[active]?.id;
  useEffect(() => {
    dialog.current?.querySelector('.palette-item.active')?.scrollIntoView?.({ block: 'nearest' });
  }, [dialog, active, activeID]);
  function choose(item?: PaletteItem) { if (item) { close(); item.run(); } }
  let lastGroup = '';
  return <div className="palette-backdrop" onClick={close}>
    <div ref={dialog} className="palette" role="dialog" aria-modal="true" aria-label="命令面板" onClick={e => e.stopPropagation()}>
      <input className="palette-input" type="search" aria-label="搜索服务、容器、虚拟机或命令"
        placeholder="搜索服务、容器、虚拟机，或输入命令…" value={query}
        onChange={e => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setIndex(i => Math.min(i + 1, Math.max(0, shown.length - 1))); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setIndex(i => Math.max(i - 1, 0)); }
          else if (e.key === 'Enter') { e.preventDefault(); choose(shown[active]); }
        }} />
      <div className="palette-list" role="listbox" aria-label="搜索结果">
        {shown.map((item, i) => {
          const head = item.group !== lastGroup ? item.group : '';
          lastGroup = item.group;
          return <div key={item.id}>
            {head && <p className="palette-group">{head}</p>}
            <button type="button" role="option" aria-selected={i === active}
              className={'palette-item' + (i === active ? ' active' : '')}
              onMouseEnter={() => setIndex(i)} onClick={() => choose(item)}>
              <span className="palette-label">{item.label}</span>
              <span className="palette-hint">{item.hint}</span>
            </button>
          </div>;
        })}
        {!shown.length && <p className="palette-empty" role="status">
          {loading ? '正在加载容器与虚拟机…' : '没有匹配的结果'}</p>}
        {loading && shown.length > 0 && <p className="palette-empty">正在加载容器与虚拟机…</p>}
      </div>
      <p className="palette-foot">↑↓ 选择 · 回车打开 · Esc 关闭</p>
    </div>
  </div>;
}
