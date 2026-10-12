/**
 * Vision skill — describes screenshots via MiniMax M3 (multimodal).
 * MiniMax uses OpenAI-compatible API with image_url support.
 *
 * Usage:
 *   import { describeImage } from './vision.js';
 *   const desc = await describeImage('/path/to/screenshot.png', 'What is visible?');
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from 'dotenv';

config({ path: path.resolve(import.meta.dirname, '..', '..', '.env'), quiet: true });

const KEY = process.env.MINIMAX_API_KEY || '';
const BASE = 'https://api.minimax.io/v1';
const MODEL = 'minimax-m3';

/**
 * Describe an image using MiniMax M3.
 * @param {string|Buffer} image - file path or PNG buffer
 * @param {string} [prompt] - what to ask
 * @returns {Promise<string>}
 */
export async function describeImage(image, prompt) {
  if (!KEY) throw new Error('MINIMAX_API_KEY not set in dreambox/.env');

  const buffer = Buffer.isBuffer(image) ? image : fs.readFileSync(image);
  const b64 = buffer.toString('base64');
  const dataUrl = `data:image/png;base64,${b64}`;

  const body = {
    model: MODEL,
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: dataUrl } },
        { type: 'text', text: prompt || 'Describe this screenshot in detail. What page is this? What UI elements, buttons, text, and navigation are visible? What state is the page in?' },
      ],
    }],
    max_tokens: 1024,
  };

  const resp = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`MiniMax vision error ${resp.status}: ${err.slice(0, 300)}`);
  }

  const data = await resp.json();
  return data.choices?.[0]?.message?.content?.trim() || '(no description)';
}

/**
 * Prime a browser run with a visual read of the opening screenshot.
 * Mirrors vision.py's describe_opening().
 */
export async function primeWithVision(screenshot, task) {
  const prompt = task
    ? `Task: "${task}". This is a screenshot of the current browser page. Describe what you see that helps with this task. What buttons, inputs, links, or navigation elements are relevant? Any obstacles?`
    : 'Describe this browser screenshot. Page, UI elements, state.';
  const description = await describeImage(screenshot, prompt);
  const png = Buffer.isBuffer(screenshot) ? screenshot : fs.readFileSync(screenshot);
  return { description, png };
}

export default { describeImage, primeWithVision };
