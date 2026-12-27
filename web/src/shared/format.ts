export function formatBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const power = bytes > 0 ? Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(bytes) / 10))) : 0;
  return (bytes / 1024 ** power).toFixed(power === 0 ? 0 : 1).replace(/\.0$/, '') + ' ' + units[power];
}
