/** URL-derived labels shared by the Dashboard and workspace catalog. */
export function repositoryName(value: string): string {
    const input = value.trim();
    let path = input;
    try { path = new URL(input).pathname; } catch { path = input.replace(/^(?:[^@/]+@)?[^/:]+:/, ''); }
    const segment = path.replace(/\/+$/, '').split('/').at(-1) ?? '';
    try { return decodeURIComponent(segment).replace(/\.git$/i, '').toLowerCase(); } catch { return segment.replace(/\.git$/i, '').toLowerCase(); }
}

export function validRepositoryUrl(value: string): boolean {
    if (/[\s\x00-\x1f\x7f]/.test(value) || value.startsWith('-')) return false;
    if (value.startsWith('/')) return !!repositoryName(value);
    if (/^(?:[^@/:]+@)?[^/:]+:[^/].+/.test(value) && !value.includes('://')) return !!repositoryName(value);
    try {
        const url = new URL(value);
        return ['https:', 'ssh:', 'file:'].includes(url.protocol) && !!repositoryName(value) && (url.protocol === 'file:' || !!url.hostname) && !url.search && !url.hash;
    } catch { return false; }
}

/** Valid absolute Git URLs only; keeps HTTP and SSH aliases comparable in UI. */
export function repositoryUrlIdentity(value: string): string {
    const input = value.trim();
    try {
        const url = new URL(input.startsWith('/') ? 'file://' + input : input);
        const path = decodeURIComponent(url.pathname).replace(/\/+$/, '');
        if (url.protocol === 'file:') return 'file://' + path;
        return url.host.toLowerCase() + '/' + path.replace(/^\/+/, '').replace(/\.git$/i, '').toLowerCase();
    } catch {
        return input.replace(/^(?:[^@/]+@)?([^/:]+):(.+)$/, '$1/$2').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
    }
}

/** GitHub repository browser URL; do not guess browser URLs for local files or SSH ports. */
export function repositoryWebUrl(value: string): string | undefined {
    const input = value.trim();
    if (/[\s\x00-\x1f\x7f]/.test(input)) return undefined;
    try {
        const scp = /^(?:[^@/:]+@)?([^/:]+):([^/].+)$/.exec(input);
        const url = new URL(!input.includes('://') && scp ? 'ssh://' + scp[1] + '/' + scp[2] : input);
        if (url.hostname !== 'github.com') return undefined;
        if (!['https:', 'ssh:'].includes(url.protocol) || url.password || url.search || url.hash || (url.protocol === 'https:' && url.username) || (url.protocol === 'ssh:' && url.port)) return undefined;
        const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
        if (!/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(path)) return undefined;
        return 'https://' + url.host + path;
    } catch { return undefined; }
}
