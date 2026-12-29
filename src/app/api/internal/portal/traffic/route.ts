import { NextResponse } from "next/server";
import { z } from "zod";
import { hasValidPortalSyncToken } from "@/lib/auth/portalSync";
import { getPortalTraffic } from "@/lib/db/portalTraffic";

const MAX_RANGE = 86400;
const LAST_TIME = 8.64e12; // the last second a Date can hold

const seconds = z.coerce.number().int().positive().max(LAST_TIME);
const rangeSchema = z
  .object({ from: seconds, to: seconds, step: z.enum(["60", "3600"]).transform(Number) })
  .refine(
    ({ from, to, step }) =>
      from % step === 0 && to % step === 0 && to > from && to - from <= MAX_RANGE
  );

export async function GET(request: Request) {
  if (!hasValidPortalSyncToken(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const range = rangeSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!range.success) return NextResponse.json({ error: "Invalid range" }, { status: 400 });

  try {
    return NextResponse.json(await getPortalTraffic(range.data));
  } catch (error) {
    console.error("[portal-traffic] read failed:", error);
    return NextResponse.json({ error: "Could not read traffic" }, { status: 500 });
  }
}
