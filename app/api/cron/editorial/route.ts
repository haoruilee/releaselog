import { NextResponse } from "next/server";
import {
  listDbEditorialArticles,
  upsertEditorialArticle,
  validateEditorialArticlePayload,
} from "@/lib/editorial-store";

export const dynamic = "force-dynamic";

function verifyCron(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return process.env.NODE_ENV !== "production";
  }
  return request.headers.get("authorization") === `Bearer ${secret}`;
}

export async function GET(request: Request) {
  if (!verifyCron(request)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const url = new URL(request.url);
    const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const status = url.searchParams.get("status")?.trim() || undefined;
    const articles = await listDbEditorialArticles({
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
      status,
    });
    return NextResponse.json({
      ok: true,
      count: articles.length,
      articles,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!verifyCron(request)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const validation = validateEditorialArticlePayload(body);
  if (!validation.ok) {
    return NextResponse.json(
      { error: "validation_failed", details: validation.errors },
      { status: 400 },
    );
  }

  try {
    const saved = await upsertEditorialArticle(validation.article);
    return NextResponse.json({ ok: true, article: saved });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message === "db_unconfigured" ? 503 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
