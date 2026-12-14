import { getCollection, render } from 'astro:content';
import fs from "fs";
import path from "path";
import yaml from "yaml";

export async function getPublishedArticles() {
  return await getCollection("article", ({ data }) => !data.draft);
}

/** Unique tags used by published articles, sorted alphabetically. */
export async function getUsedTags() {
  const articles = await getPublishedArticles();
  return [...new Set(articles.flatMap((article) => article.data.tags))].sort();
}

export function getTagUrl(tag: string) {
  return `/articles/tag/${normalizeSpaceAndCase(tag)}`;
}

export async function getSearchIndex() {
  const articles = await getPublishedArticles();

  return await Promise.all(
    articles.map(async (entry) => {
      const { headings } = await render(entry);
      return {
        type: entry.data.tags.includes("Snippet") ? "snippet" : "article",
        title: entry.data.title,
        url: `/articles/${entry.id}`,
        headings: headings.map(({ text, slug, depth }) => ({ text, slug, depth })),
      };
    })
  );
}

export function normalizeSpaceAndCase(input: string) {
  return input.trim().replace(/\s+/g, '-').toLowerCase();
}

export function getYamlToJsonData(fileLocation: string) {
  const filePath = path.resolve(fileLocation);
  const fileContents = fs.readFileSync(filePath, "utf8");
  return yaml.parse(fileContents);
}
