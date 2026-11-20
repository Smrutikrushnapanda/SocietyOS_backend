export function whatsappAiConfig() {
  return {
    enabled: process.env.WHATSAPP_AI_ENABLED?.trim().toLowerCase() === 'true',
    apiKey: (process.env.GROQ_API_KEY || process.env.groq_api_key || '').trim(),
    model: process.env.GROQ_MODEL?.trim() || 'openai/gpt-oss-20b',
  };
}
