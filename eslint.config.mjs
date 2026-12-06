import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import prettier from "eslint-config-prettier/flat";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "**/dist/",
    "**/.test-dist/",
    "**/coverage/",
    "plugins/pstack/bundle/",
  ]),
  {
    name: "project/strict-typed-js-ts",
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      ecmaVersion: "latest",
      globals: globals.nodeBuiltin,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: "error",
      reportUnusedInlineConfigs: "error",
    },
    rules: {
      eqeqeq: ["error", "always"],
      "no-eval": "error",
      "no-new-func": "error",
      "no-var": "error",
      "prefer-const": "error",
      "no-restricted-globals": [
        "error",
        "require",
        "module",
        "exports",
        "__dirname",
        "__filename",
      ],
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-check": false,
          "ts-expect-error": true,
          "ts-ignore": true,
          "ts-nocheck": true,
        },
      ],
      "@typescript-eslint/no-floating-promises": [
        "error",
        { checkThenables: true, ignoreVoid: false },
      ],
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/strict-boolean-expressions": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { args: "all", caughtErrors: "all" },
      ],
    },
  },
  {
    name: "project/explicit-type-imports",
    files: ["**/*.{ts,mts,cts,tsx}"],
    rules: {
      "@typescript-eslint/no-import-type-side-effects": "error",
    },
  },
  {
    name: "project/esm-node-only",
    files: ["**/*.{cjs,cts,jsx,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "Program",
          message:
            "Use ESM JavaScript or TypeScript without JSX in this Node project.",
        },
      ],
    },
  },
  {
    name: "project/tui-entry-type-project",
    files: ["plugins/pstack/tui.ts"],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: "./tsconfig.tui.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    name: "project/gui-entry-type-project",
    files: ["plugins/pstack/gui.ts", "plugins/pstack/vite.config.ts"],
    languageOptions: {
      globals: globals.browser,
      parserOptions: {
        projectService: false,
        project: "./tsconfig.gui.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  prettier,
]);
