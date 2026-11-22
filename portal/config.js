/*
 * Portal configuration.
 * apiUrl: the webhook URL of the n8n workflow this copy talks to. "Agent API" (live,
 *         /webhook/agent-api) writes to the production sub-account. "dev_Agent API"
 *         (staging, /webhook/dev-agent-api) writes to staging and refuses any hirer
 *         email that does not end @wakacampa.com. Leave empty for demo mode.
 */
window.PORTAL_CONFIG = {
  apiUrl: 'https://n8n.wakacampa.com/webhook/agent-api',
  brand: 'Waka Campa',
  logoUrl: 'https://storage.googleapis.com/msgsndr/wMnxsKTekNKeaukJxYh8/media/17385b50-5c58-4caf-8349-97b9179032b2.jpg',
  supportEmail: 'support@wakacampa.com',
  defaultPickupTime: '10:00',
  defaultDropoffTime: '10:00',
  /* Fallback vehicle photos by category name (RCM's own images). RCM's imageurl is used first when it sends one. */
  vehicleImages: {
    'outrider': 'https://rentalcarmanagerau.blob.core.windows.net/public/nzwakacampa737/outrider.jpg',
    'explorer neo': 'https://rentalcarmanagerau.blob.core.windows.net/public/nzwakacampa737/explorer-neo_rcm.jpeg',
    'explorer': 'https://rentalcarmanagerau.blob.core.windows.net/public/nzwakacampa737/explorer_rcm.jpeg',
    'explorer saver': 'https://rentalcarmanagerau.blob.core.windows.net/public/nzwakacampa737/explorer-saver_rcm.jpeg'
  }
};
