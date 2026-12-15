type IconProps = { size?: number; className?: string };

// Keep existing visual variants here rather than embedding SVG in consumers.
const paths = {
  repo: 'M6 3h12v18H6V3Zm3 5h6m-6 4h6m-6 4h3',
  code: 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16',
  folder: 'M3 7V4h7l2 3h9v13H3V7Z',
  folderRounded: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  sync: 'M20 7v5h-5M4 17v-5h5M5 8a8 8 0 0 1 13-3l2 7M4 12l2 7a8 8 0 0 0 13-3',
  retry: 'M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  edit: 'm16 4 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15l-1 6Z',
  back: 'M19 12H5m7-7-7 7 7 7',
  sort: 'M4 6h16M4 12h10M4 18h4M18 11v9m-3-3 3 3 3-3',
  chevronUp: 'm6 15 6-6 6 6',
  chevronDown: 'm6 9 6 6 6-6',
  test: 'M9 3h6m-5 0v7L5 20h14l-5-10V3M8 14h8',
  play: 'm9 5 11 7-11 7V5Z',
  info: 'M12 8h.01M12 11v6M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
} as const;

export function Icon({ name, size = 17, strokeWidth = 1.7, className }: IconProps & { name: keyof typeof paths; strokeWidth?: number }) {
  return <svg aria-hidden="true" width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name] ?? paths.info} /></svg>;
}
export function TrashIcon({ size = 16, className }: IconProps) { return <Icon name="trash" size={size} className={className} strokeWidth={1.8} />; }
export function RetryIcon({ size = 16, className }: IconProps) { return <Icon name="retry" size={size} className={className} strokeWidth={1.8} />; }
export function EditIcon({ size = 18, className }: IconProps) { return <Icon name="edit" size={size} className={className} strokeWidth={1.8} />; }
export function BackIcon({ size = 18, className }: IconProps) { return <Icon name="back" size={size} className={className} strokeWidth={1.8} />; }
export function SortIcon({ size = 18, className }: IconProps) { return <Icon name="sort" size={size} className={className} strokeWidth={1.8} />; }
export function FolderIcon({ size = 15, className }: IconProps) { return <Icon name="folderRounded" size={size} className={className} strokeWidth={1.8} />; }
// Settings uses 2.7 to preserve its old 1.8 stroke when moving from a 16-unit viewBox to 24.
export function ChevronIcon({ direction = 'down', size = 16, strokeWidth = 1.7, className }: IconProps & { direction?: 'up' | 'down'; strokeWidth?: number }) { return <Icon name={direction === 'up' ? 'chevronUp' : 'chevronDown'} size={size} className={className} strokeWidth={strokeWidth} />; }
export function Gear({ size = 20, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true"><polygon points="19.96,11.22 22.45,13.03 22.05,15.05 19.06,15.77 18.18,17.08 18.66,20.12 16.95,21.26 14.32,19.66 12.78,19.96 10.97,22.45 8.95,22.05 8.23,19.06 6.92,18.18 3.88,18.66 2.74,16.95 4.34,14.32 4.04,12.78 1.55,10.97 1.95,8.95 4.94,8.23 5.82,6.92 5.34,3.88 7.05,2.74 9.68,4.34 11.22,4.04 13.03,1.55 15.05,1.95 15.77,4.94 17.08,5.82 20.12,5.34 21.26,7.05 19.66,9.68"/><circle cx="12" cy="12" r="3.2"/></svg>;
}
export function SpinnerIcon({ size = 24, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity=".2" strokeWidth="2" /><path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>;
}
