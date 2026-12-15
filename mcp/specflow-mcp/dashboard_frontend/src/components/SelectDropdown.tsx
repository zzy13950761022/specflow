import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface DropdownOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export function SelectDropdown({ options, value, onSelect, label, placeholder, icon, disabled = false, className = '' }: {
  options: DropdownOption[];
  value: string | null;
  onSelect: (value: string) => void;
  label: string;
  placeholder?: string;
  icon?: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const selected = options.find((option) => option.value === value);
  const open = rect !== null;
  const menuWidth = rect ? Math.min(Math.max(rect.width, 240), window.innerWidth - 16) : 0;

  useEffect(() => {
    if (disabled) { setRect(null); return; }
    if (!open) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !menuRef.current?.contains(target)) setRect(null);
    };
    const dismiss = () => setRect(null);
    const repositionOnScroll = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setRect(buttonRef.current?.getBoundingClientRect() ?? null);
    };
    document.addEventListener('mousedown', close);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', repositionOnScroll, true);
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)');
    const index = options.filter(option => !option.disabled).findIndex((option) => option.value === value);
    items?.[Math.max(0, index)]?.focus();
    return () => {
      document.removeEventListener('mousedown', close);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', repositionOnScroll, true);
    };
  }, [open, options, value, disabled]);

  function closeAndFocus() {
    setRect(null);
    buttonRef.current?.focus();
  }

  return <>
    <button
      type="button"
      ref={buttonRef}
      disabled={disabled}
      aria-label={label}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      title={icon ? `${label}: ${selected?.label ?? placeholder ?? ''}` : undefined}
      onClick={() => setRect(open ? null : buttonRef.current?.getBoundingClientRect() ?? null)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setRect(buttonRef.current?.getBoundingClientRect() ?? null);
        }
      }}
      className={`flex shrink-0 items-center gap-2 bg-white border border-blue-200 rounded-lg pl-3 pr-2.5 py-1.5 text-sm text-gray-800 hover:border-blue-300 focus:border-blue-500 outline-none transition disabled:opacity-50 ${className}`}
    >
      {icon ?? <span className="truncate flex-1 text-left">{selected?.label ?? placeholder}</span>}
      <span aria-hidden="true" className={`text-[10px] text-slate-500 transition-transform ${open ? 'rotate-180' : ''}`}>▼</span>
    </button>
    {rect && createPortal(
      <div
        ref={menuRef}
        id={menuId}
        role="listbox"
        aria-label={label}
        style={{ position: 'fixed',
          ...(window.innerHeight - rect.bottom - 14 < Math.min(320, options.length * 48 + 8) && rect.top > window.innerHeight - rect.bottom
            ? { bottom: window.innerHeight - rect.top + 6, maxHeight: Math.min(320, rect.top - 14) }
            : { top: rect.bottom + 6, maxHeight: Math.min(320, window.innerHeight - rect.bottom - 14) }),
          left: Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8)), width: menuWidth, zIndex: 9999 }}
        className="glass rounded-xl overflow-y-auto max-h-80 py-1 shadow-xl"
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') { event.preventDefault(); closeAndFocus(); }
          if (event.key === 'Tab') { closeAndFocus(); }
          const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? []);
          if (!items.length) return;
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === 'ArrowDown' ? (index + 1) % items.length
            : event.key === 'ArrowUp' ? (index - 1 + items.length) % items.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : null;
          if (next !== null) { event.preventDefault(); items[next]?.focus(); }
        }}
      >
        {options.map((option) => <button
          key={option.value}
          type="button"
          role="option"
          disabled={option.disabled}
          aria-disabled={option.disabled || undefined}
          aria-selected={option.value === value}
          tabIndex={-1}
          onClick={() => { if (option.disabled) return; onSelect(option.value); closeAndFocus(); }}
          className={`w-full text-left px-3 py-2 text-sm transition flex flex-col gap-0.5 ${option.disabled ? 'text-gray-400 cursor-not-allowed' : option.value === value ? 'joule-gradient text-white' : 'hover:bg-blue-50 text-gray-800'}`}
        >
          <span className="font-medium truncate">{option.label}</span>
          {option.description && <span className={`text-[11px] truncate ${option.disabled ? 'text-slate-400' : option.value === value ? 'opacity-70' : 'text-slate-500'}`}>{option.description}</span>}
        </button>)}
      </div>, buttonRef.current?.closest('dialog') ?? document.body
    )}
  </>;
}
