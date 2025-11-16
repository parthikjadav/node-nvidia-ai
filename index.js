import { ChatOpenAI } from '@langchain/openai';
import dotenv from 'dotenv';
import sqlite3 from 'sqlite3';
import { randomUUID } from 'crypto';
import winston from 'winston';

import { ROLES } from './constants/index.js';
import { researcherSystemPrompt } from './roles/researcher.js';
import { outlineSystemPrompt } from './roles/outline.js';
import { draftSystemPrompt } from './roles/draft.js';
import { seoEnhancerSystemPrompt } from './roles/seoEnhancer.js';
import { editorSystemPrompt } from './roles/editor.js';
import { reviewSystemPrompt } from './roles/review.js';

dotenv.config();

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ level, message, timestamp, ...meta }) => {
      const metaJson = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
      return `${timestamp} [${level}] ${message}${metaJson}`;
    }),
  ),
  transports: [new winston.transports.Console()],
});

if (!process.env.NVIDIA_API_KEY) {
  throw new Error('API key missing');
}

const DEFAULT_MODEL ='meta/llama3-8b-instruct';

// Configure which model to use for each step. You can change these values
// to point different steps at different models.
const STEP_MODELS = {
  [ROLES.RESEARCHER]: DEFAULT_MODEL,
  [ROLES.OUTLINE]: DEFAULT_MODEL,
  [ROLES.DRAFT]: 'deepseek-ai/deepseek-v3.1',
  [ROLES.SEO_ENHANCER]: DEFAULT_MODEL,
  [ROLES.EDITOR]: 'deepseek-ai/deepseek-v3.1',
  [ROLES.REVIEW]: DEFAULT_MODEL,
};

const llmCache = {};

function getLlmForStep(stepName) {
  const model = STEP_MODELS[stepName] ?? DEFAULT_MODEL;

  if (!llmCache[model]) {
    llmCache[model] = new ChatOpenAI({
      model,
      temperature: 0.2,
      apiKey: process.env.NVIDIA_API_KEY,
      configuration: {
        baseURL: 'https://integrate.api.nvidia.com/v1',
      },
    });
  }

  return llmCache[model];
}

const db = new sqlite3.Database('blog_workflow.db');

function initDb() {
  return new Promise((resolve, reject) => {
    db.run(
      `CREATE TABLE IF NOT EXISTS blog_runs (
        id TEXT PRIMARY KEY,
        topic TEXT,
        research TEXT,
        outline TEXT,
        draft TEXT,
        seo_instructions TEXT,
        edited_draft TEXT,
        review_json TEXT
      )`,
      (err) => {
        if (err) reject(err);
        else resolve();
      },
    );
  });
}

function saveResultToDb(result) {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO blog_runs (id, topic, research, outline, draft, seo_instructions, edited_draft, review_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        result.id,
        result.topic,
        result.research,
        result.outline,
        result.draft,
        result.seoInstructions,
        result.editedDraft,
        JSON.stringify(result.review),
      ],
      (err) => {
        if (err) reject(err);
        else resolve();
      },
    );
  });
}

async function runStep(stepName, systemPrompt, userPrompt) {
  const llm = getLlmForStep(stepName);
  logger.info('Starting step', { step: stepName, model: STEP_MODELS[stepName] ?? DEFAULT_MODEL });

  const response = await llm.invoke([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  const content =
    typeof response.content === 'string'
      ? response.content
      : response.content
          .map((part) => ('text' in part ? part.text : ''))
          .join('');

  logger.info('Finished step', { step: stepName });
  // If you want to see raw content, switch this to logger.debug(content);
  return content;
}

function generateId() {
  return randomUUID();
}

async function runTopicWorkflow(topic) {
  logger.info('Starting blog workflow', { topic });

  const research = await runStep(
    ROLES.RESEARCHER,
    researcherSystemPrompt,
    `Topic: ${topic}`,
  );

  const outline = await runStep(
    ROLES.OUTLINE,
    outlineSystemPrompt,
    `Topic: ${topic}\n\nResearch notes:\n${research}`,
  );

  const draft = await runStep(
    ROLES.DRAFT,
    draftSystemPrompt,
    `Topic: ${topic}\n\nOutline:\n${outline}`,
  );

  const seoInstructions = await runStep(
    ROLES.SEO_ENHANCER,
    seoEnhancerSystemPrompt,
    `Topic: ${topic}\n\nCurrent blog draft:\n${draft}`,
  );

  const editedDraft = await runStep(
    ROLES.EDITOR,
    editorSystemPrompt,
    `Original blog draft:\n${draft}\n\nSEO instructions to follow:\n${seoInstructions}`,
  );

  const reviewText = await runStep(
    ROLES.REVIEW,
    reviewSystemPrompt,
    `Edited blog draft:\n${editedDraft}`,
  );

  let review;
  try {
    review = JSON.parse(reviewText);
  } catch (e) {
    review = { raw: reviewText };
  }

  const result = {
    id: generateId(),
    topic,
    research,
    outline,
    draft,
    seoInstructions,
    editedDraft,
    review,
  };

  await saveResultToDb(result);
  logger.info('Saved workflow result to SQLite (blog_workflow.db, table blog_runs)', {
    topic,
    id: result.id,
  });
}

async function getTopicsFromRss(feedUrl, count = 10) {
  const res = await fetch(feedUrl);

  if (!res.ok) {
    throw new Error(`Failed to fetch RSS feed: ${feedUrl}, status: ${res.status}`);
  }

  const xml = await res.text();

  const topics = [];
  const itemRegex = /<item[\s\S]*?<\/item>/g;
  let match;

  while (topics.length < count && (match = itemRegex.exec(xml))) {
    const itemXml = match[0];
    const titleMatch =
      itemXml.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/) ||
      itemXml.match(/<title>([\s\S]*?)<\/title>/);

    if (titleMatch && titleMatch[1]) {
      const title = titleMatch[1].trim().replace(/\s+/g, ' ');
      if (title) {
        topics.push(title);
      }
    }
  }

  return topics;
}

function getExistingTopics(topics) {
  if (!topics.length) {
    return Promise.resolve(new Set());
  }

  const placeholders = topics.map(() => '?').join(', ');
  const sql = `SELECT DISTINCT topic FROM blog_runs WHERE topic IN (${placeholders})`;

  return new Promise((resolve, reject) => {
    db.all(sql, topics, (err, rows) => {
      if (err) {
        reject(err);
        return;
      }

      const existing = new Set(rows.map((row) => row.topic));
      resolve(existing);
    });
  });
}

async function filterNewTopics(topics) {
  const existing = await getExistingTopics(topics);
  return topics.filter((topic) => !existing.has(topic));
}

async function main() {
  await initDb();

  const feedUrl = 'https://feeds.feedburner.com/TechCrunch/';
  const rawTopics = await getTopicsFromRss(feedUrl, 10);

  const cleanedTopics = rawTopics
    .map((topic) => (typeof topic === 'string' ? topic.trim() : ''))
    .filter((topic) => topic.length > 0);

  const uniqueTopics = Array.from(new Set(cleanedTopics));

  const topics = await filterNewTopics(uniqueTopics);

  logger.info('Loaded topics from RSS feed', {
    feedUrl,
    rawCount: rawTopics.length,
    afterValidationCount: uniqueTopics.length,
    newCount: topics.length,
  });

  if (!topics.length) {
    throw new Error(`No new topics found in RSS feed: ${feedUrl}`);
  }

  const concurrency = 5;

  for (let i = 0; i < topics.length; i += concurrency) {
    const batch = topics.slice(i, i + concurrency);
    await Promise.all(batch.map(runTopicWorkflow));
  }
}

main().catch((err) => {
  logger.error('Error running workflow', { err });
});