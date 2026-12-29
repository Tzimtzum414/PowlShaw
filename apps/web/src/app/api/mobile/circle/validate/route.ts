import { readJson } from "../../../../../server/http/request-body";
import { validateV3 } from "../../../../../server/mobile/v3-circle-powlshaw";
import { withDevice, invalidInput } from "../../../../../server/mobile/session";
import { circleRefs, validateCircle } from "../../../../../server/mobile/circle";
import { privateJson } from "../../../../../server/http/private-response";

export async function POST(request: Request) {
  if (request.headers.get("X-PowlShaw-Client-Api") === "v3") return validateV3(request);
  return withDevice(request, async (client, userId) => {
    const body = await readJson(request).catch(() => null);
    const input = circleRefs.safeParse(
      body && typeof body === "object" && "refs" in body ? body.refs : null,
    );
    if (!input.success) return invalidInput();
    return privateJson(await validateCircle(client, userId, input.data));
  });
}
