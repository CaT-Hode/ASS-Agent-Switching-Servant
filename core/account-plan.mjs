const plans = { free: 'Free', plus: 'Plus', pro: 'Pro', max: 'Max', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
  pro5x: 'Pro 5×', pro20x: 'Pro 20×', max5x: 'Max 5×', max20x: 'Max 20×', max_5x: 'Max 5×', max_20x: 'Max 20×' };
// Match the prescribed labels for explicit Codex plan codes. A quota window is not a plan identifier.
const codexPlans = {
  free: 'Free', go: 'Go', plus: 'Plus', prolite: 'Pro 100', pro: 'Pro 200', promax: 'Pro 500',
  team: 'Business', self_serve_business_usage_based: 'Business', self_serve_business_prolite: 'Business Premium',
  business: 'Enterprise', enterprise: 'Enterprise', ent26: 'Enterprise', enterprise_cbp_usage_based: 'Enterprise',
  enterprise_cbp_automation: 'Enterprise (Automation)', hc_consumption: 'Enterprise', law: 'Enterprise', finserv: 'Enterprise',
  edu: 'Edu', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro', sci: 'Academic Researchers', sci_plus: 'Academic Researchers Plus',
};
export function accountPlan(account, clientId) {
  const fields = [...(account?.quota?.fields || []), ...(account?.profile?.fields || [])];
  const get = (id) => fields.find((f) => f.id === id)?.value;
  const plan = get('plan'), tier = get('tier');
  if (!plan) return '';
  if (clientId === 'codex' && account?.kind !== 'api' && account?.authType !== 'api') {
    const code = String(plan).trim().toLowerCase();
    if (Object.hasOwn(codexPlans, code)) return codexPlans[code];
    const numbered = /^pro[\s_-]?(100|200|500)$/.exec(code);
    return numbered ? 'Pro ' + numbered[1] : '';
  }
  // Only explicit native entitlement tiers. Do not infer 5x/20x from usage.
  if (String(plan).toLowerCase() === 'max' && /^default_claude_max_(5|20)x$/.test(tier || '')) return 'Max ' + tier.match(/(5|20)x$/)[1] + '×';
  return plans[String(plan).toLowerCase()] || String(plan);
}
