import { Checkbox as CheckboxPrimitive } from 'radix-ui';
import { useId, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { dropsHeldRepeat } from './heldKey';
import { Icon } from './icon';
import { AppIcons } from './icons';
import { DISABLED, FOCUS_RING } from './styles';

export function Checkbox({ checked, onCheckedChange, label, disabled, id, truncate = false, 'aria-describedby': describedBy }: {
  checked: boolean | 'indeterminate';
  onCheckedChange: (checked: boolean) => void;
  label?: ReactNode;
  // Keeps a long name on one line, with the whole name on hover.
  truncate?: boolean;
  disabled?: boolean;
  id?: string;
  // The id of the text that explains the box, when the page shows one beside it.
  'aria-describedby'?: string;
}) {
  const autoId = useId();
  const boxId = id ?? autoId;
  return (
    <span className={cn('inline-flex items-center gap-2', truncate && 'min-w-0')}>
      <CheckboxPrimitive.Root
        id={boxId}
        checked={checked}
        disabled={disabled}
        aria-describedby={describedBy}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        // One change per press: the repeats of a held Space are dropped (heldKey.ts).
        onKeyDown={dropsHeldRepeat}
        className={cn(
          'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-control border border-control-border bg-field text-on-emphasis data-[state=checked]:border-emphasis data-[state=checked]:bg-emphasis data-[state=indeterminate]:border-emphasis data-[state=indeterminate]:bg-emphasis',
          FOCUS_RING,
          DISABLED,
        )}
      >
        <CheckboxPrimitive.Indicator>
          <Icon icon={checked === 'indeterminate' ? AppIcons.mixed : AppIcons.done} size="sm" />
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      {label && <label htmlFor={boxId} title={truncate && typeof label === 'string' ? label : undefined} className={cn('text-ui text-label', truncate && 'min-w-0 truncate')}>{label}</label>}
    </span>
  );
}
