import {
  buildOneDriveAuthorizeUrl,
  encodeOAuthState,
  getOneDriveOAuthConfig,
  OneDriveOAuthError,
  oneDriveOAuthFailure,
  oneDriveOAuthHeaders,
} from "../../../../../../server/mobile/onedrive-oauth";

export function GET(request: Request): Response {
  if (request.headers.has("cookie") && request.headers.has("authorization"))
    return oneDriveOAuthFailure("unauthorized");
  if (request.url.length > 8192) return oneDriveOAuthFailure("invalid_input");
  const params = new URL(request.url).searchParams;
  const config = getOneDriveOAuthConfig();
  if (!config.configured) return oneDriveOAuthFailure("onedrive_not_configured");

  function required(name: string): string {
    const values = params.getAll(name);
    if (values.length !== 1 || !values[0]) throw new OneDriveOAuthError("invalid_input");
    return values[0];
  }

  try {
    const { clientId, redirectUri } = config;
    const authUrl = buildOneDriveAuthorizeUrl({
      clientId,
      redirectUri,
      codeChallenge: required("code_challenge"),
      state: encodeOAuthState({ nonce: required("nonce"), returnTo: required("return_to") }),
    });
    const headers = oneDriveOAuthHeaders();
    if (params.get("mode") === "json") {
      return Response.json(
        { version: "v3", ok: true, data: { configured: true, authUrl, redirectUri } },
        { headers },
      );
    }
    headers.set("Location", authUrl);
    return new Response(null, { status: 302, headers });
  } catch (error) {
    if (error instanceof OneDriveOAuthError) return oneDriveOAuthFailure(error.code);
    throw error;
  }
}
