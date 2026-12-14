// Usage view: quick links to each AI subscription's tools.
type Option = readonly [label: string, url: string, detail: string];

const options = {
  google: [
    ['Generate a video', 'https://flow.google.com/', 'Open Google Flow to turn a prompt or reference image into a clip.'],
    ['Create with Gemini', 'https://gemini.google.com/app', 'Ask for an image, a video or music in a new chat.'],
    ['Research a topic', 'https://gemini.google.com/app', 'Choose Deep Research in Gemini to build a report with sources.'],
    ['Study your sources', 'https://notebooklm.google.com/', 'Add documents to a notebook, ask questions or create an audio overview.'],
    ['Draft an email', 'https://mail.google.com/', 'Open Gmail and use Gemini to write or proofread a draft.'],
    ['Write a document', 'https://docs.google.com/document/', 'Draft or revise text with Gemini in Google Docs.'],
    ['See Google AI plan benefits', 'https://one.google.com/about/google-ai-plans/', 'Compare features and regional availability.'],
  ],
  chatgpt: [
    ['Generate or edit an image', 'https://chatgpt.com/images/', 'Describe the image you want or upload one to change.'],
    ['Run deep research', 'https://chatgpt.com/deepresearch', 'Investigate a question and get a report with sources.'],
    ['Analyze files and data', 'https://chatgpt.com/', 'Attach a spreadsheet or PDF to compare figures, make charts or summarize findings.'],
    ['Write, study or talk', 'https://chatgpt.com/', 'Start a chat to draft text, search the web, use study mode or speak with voice.'],
    ['See ChatGPT plan features', 'https://chatgpt.com/pricing/', 'Explore tools for sites, slides, shared work and connected apps.'],
  ],
  codex: [
    ['Start a coding task', 'https://chatgpt.com/codex', 'Open Codex to work on a repository, fix a bug or review changes.'],
    ['Set up Codex locally', 'https://developers.openai.com/codex/', 'Find the app, editor and command-line setup guides.'],
  ],
  antigravity: [
    ['Get the app or editor extension', 'https://antigravity.google/download', 'Choose your Antigravity desktop app, terminal client or IDE extension.'],
    ['Set up a coding workspace', 'https://antigravity.google/docs/cli/tutorial', 'Follow the guide for your editor or terminal.'],
  ],
  claude: [
    ['Code in the browser', 'https://claude.ai/code', 'Connect a repository and start a Claude Code session.'],
    ['Write and research with Claude', 'https://claude.ai/new', 'Search the web, analyze files or draft a document.'],
    ['Organize a project', 'https://claude.ai/projects', 'Keep related chats, instructions and reference files together.'],
    ['Build an artifact', 'https://claude.ai/artifacts', 'Create or revisit an interactive tool or document.'],
    ['See Claude plan features', 'https://claude.com/pricing', 'Check access to coding, research and productivity tools.'],
  ],
  deepseek: [
    ['See usage and bills', 'https://platform.deepseek.com/usage', 'Spending by day and model on the DeepSeek platform.'],
    ['Top up the balance', 'https://platform.deepseek.com/top_up', 'Add money to the pay-as-you-go API account.'],
    ['Check API prices', 'https://api-docs.deepseek.com/quick_start/pricing', 'Price per million tokens; off-peak hours are half price.'],
  ],
  credits: [
    ['Check Google AI credits', 'https://one.google.com/ai/activity', 'View credit activity for the signed-in Google One account.'],
    ['Check Google Cloud billing credits', 'https://console.cloud.google.com/billing', 'Select a billing account and open Credits to see eligible promotions.'],
  ],
  drive: [
    ['Open your files', 'https://drive.google.com/drive/my-drive', 'Upload, organize or share files in My Drive.'],
    ['Manage storage', 'https://one.google.com/storage', 'See how Drive, Gmail and Photos share your storage.'],
  ],
} satisfies Record<string, Option[]>;

export function SubscriptionLinks({ service }: { service: keyof typeof options }) {
  return <ul className="subscription-links">{options[service].map(([label, url, detail]) =>
    <li key={label}><a href={url} target="_blank" rel="noopener noreferrer">
      <strong>{label} <span aria-hidden="true">↗</span></strong>
      <small>{detail}</small>
    </a></li>)}</ul>;
}
