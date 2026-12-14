import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import {getYamlToJsonData} from "./utils/helper";
import { glob } from 'astro/loaders';

const tagsData = getYamlToJsonData("./src/data/tags.yaml") as { tags: [string, ...string[]] };

const articleSchema = z.object({
	title: z.string(),
	description: z.string(),
	tags: z.array(z.enum(tagsData.tags)).min(1),
	publishedDate: z.coerce.date(),
	updatedDate: z.coerce.date().optional(),
	draft: z.boolean().optional()
});

const articleCollection = defineCollection({
	loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/article' }),
	schema: articleSchema
});

export const collections = {
	'article': articleCollection,
};


type ArticleData = z.infer<typeof articleSchema>;
export type Article = ArticleData & { slug: string };
