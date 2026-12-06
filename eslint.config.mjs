import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import { createRecipeEslintConfig } from "@openlup/platform/recipe-guardrails";

export default [
  {
    ignores: [
      "node_modules/**",
      "coverage/**",
      ".vitest/**",
      ".ast-grep/**",
      "dist/**",
    ],
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2023,
      sourceType: "module",
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
    },
  },
  ...createRecipeEslintConfig({ rootPrefix: "" }),
];
