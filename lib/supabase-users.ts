/**
 * Supabase login lookups for the contributor flow.
 *
 * NOTE: cron-send-invites.ts, send-invite.ts and request-new-link.ts each still
 * carry their own copy of findUserByEmail. They were left alone on purpose —
 * they are the live invite paths and were not what this change was about — but
 * this file is where that logic should end up when one of them is next touched.
 */

function cfg(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return { url, key };
}

/**
 * Find a Supabase login by email address.
 *
 * Supabase's admin users endpoint has NO "find by email" filter. Passing
 * ?email=... is silently ignored and you get back the FIRST PAGE of every user
 * in the project, so this pages through properly.
 *
 * Returns the user id, null when the address genuinely has no login, and
 * throws when the lookup itself failed — callers need to tell "not there"
 * apart from "could not tell".
 */
export async function findUserByEmail(email: string): Promise<string | null> {
  const c = cfg();
  if (!c) throw new Error('Supabase is not configured');

  const PER_PAGE = 1000;   // Supabase's maximum
  const MAX_PAGES = 25;    // 25,000 logins; far beyond anything expected here
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const resp = await fetch(
      `${c.url}/auth/v1/admin/users?per_page=${PER_PAGE}&page=${page}`,
      { headers: { apikey: c.key, Authorization: `Bearer ${c.key}` } }
    );
    if (!resp.ok) throw new Error('Supabase user lookup failed: ' + resp.status);

    const data = await resp.json();
    const users = (data && (data.users || data)) || [];
    if (!Array.isArray(users) || users.length === 0) return null;

    const hit = users.find((u: any) =>
      String(u.email || '').trim().toLowerCase() === target
    );
    if (hit) return String(hit.id);

    if (users.length < PER_PAGE) return null;
  }
  return null;
}

/** Send a Supabase invite (the magic-link email that sets up a new login). */
export async function sendSupabaseInvite(email: string): Promise<boolean> {
  const c = cfg();
  if (!c) return false;

  const resp = await fetch(`${c.url}/auth/v1/invite`, {
    method: 'POST',
    headers: {
      apikey: c.key,
      Authorization: `Bearer ${c.key}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email: String(email).trim().toLowerCase() })
  });

  if (resp.ok) return true;

  // "already registered" means the login exists, which for our purposes is the
  // same outcome as having just made one.
  const text = (await resp.text()).toLowerCase();
  return text.includes('already') || text.includes('registered');
}
