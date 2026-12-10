import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
  {
    // Safety net: customers must never see a raw error message. Pass errors
    // through friendlyError(err, "plain fallback") from "@/lib/api/errors".
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/test/**", "src/app/admin/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='toast'][callee.property.name=/^(error|warning|message)$/] > MemberExpression[property.name='message']:not([object.computed=true])",
          message:
            "Do not show raw error.message in a toast. Use friendlyError(err, fallback).",
        },
        {
          selector:
            "CallExpression[callee.name=/^set\\w*(Error|Err|Msg|Message)$/] > MemberExpression.arguments[property.name='message']:not([object.computed=true])",
          message:
            "Do not put raw error.message in UI state. Use friendlyError(err, fallback).",
        },
      ],
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
]);

export default eslintConfig;
