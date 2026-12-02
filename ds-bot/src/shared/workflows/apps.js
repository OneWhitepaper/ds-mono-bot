// Adapted from OpenMausBot shared/skill-burger/apps.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
const APPS = {
  gmail: { label: "Gmail", domain: "gmail.com" },
  googlecalendar: { label: "Google Calendar", domain: "calendar.google.com" },
  googlesheets: { label: "Google Sheets", domain: "sheets.google.com" },
  googledocs: { label: "Google Docs", domain: "docs.google.com" },
  googledrive: { label: "Google Drive", domain: "drive.google.com" },
  googleslides: { label: "Google Slides", domain: "slides.google.com" },
  slack: { label: "Slack", domain: "slack.com" },
  github: { label: "GitHub", domain: "github.com" },
  notion: { label: "Notion", domain: "notion.so" },
  linear: { label: "Linear", domain: "linear.app" },
  sentry: { label: "Sentry", domain: "sentry.io" },
  posthog: { label: "PostHog", domain: "posthog.com" },
  discord: { label: "Discord", domain: "discord.com" },
  twitter: { label: "X", domain: "x.com" },
  reddit: { label: "Reddit", domain: "reddit.com" },
  hubspot: { label: "HubSpot", domain: "hubspot.com" },
  salesforce: { label: "Salesforce", domain: "salesforce.com" },
  jira: { label: "Jira", domain: "atlassian.com" },
  asana: { label: "Asana", domain: "asana.com" },
  trello: { label: "Trello", domain: "trello.com" },
  dropbox: { label: "Dropbox", domain: "dropbox.com" },
  airtable: { label: "Airtable", domain: "airtable.com" },
  figma: { label: "Figma", domain: "figma.com" },
  stripe: { label: "Stripe", domain: "stripe.com" },
  outlook: { label: "Outlook", domain: "outlook.com" },
  microsoftteams: { label: "Microsoft Teams", domain: "teams.microsoft.com" },
  zoom: { label: "Zoom", domain: "zoom.us" }
};
const PLAIN_APP_TOOL = /^(gmail|googlecalendar|googlesheets|googledocs|googledrive|slack|github|notion|linear)[._]([a-z][a-z0-9_]*)$/;
const logoOf = () => "";
function appMeta(slug) {
  const known = APPS[slug.toLowerCase()];
  if (known) return { ...known, logo: logoOf(slug) };
  const words = slug.replace(/[_-]+/g, " ").trim();
  return { label: words ? words[0].toUpperCase() + words.slice(1) : slug, domain: null, logo: logoOf(slug) };
}
const BARE_READ = /^(?:batch |bulk )?(?:get|read|fetch|list|query|search|lookup|retrieve)$/;
export {
  BARE_READ,
  PLAIN_APP_TOOL,
  appMeta
};
