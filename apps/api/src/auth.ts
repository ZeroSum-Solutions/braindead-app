// Re-export verifiers from @zs/core so the API and MCP server share one auth path.
export {
  createHs256Verifier, createJwksVerifier, createVerifierFromConfig, DEFAULT_CLOCK_SKEW_SECONDS,
  DEFAULT_MAX_TOKEN_LIFETIME_SECONDS, Unauthenticated,
  type IdentityVerifier, type SupabaseTokenOptions, type TokenVerifier, type VerifiedToken,
} from "@zs/core";
