// Lint rules for naota-zalo (flat config). Node globals are listed by hand so no extra package is needed.
const nodeGlobals = Object.fromEntries(["Buffer", "URL", "URLSearchParams", "console", "process"].map((g) => [g, "readonly"]));

export default [
    { ignores: ["*.config.js", "plans/", "node_modules/"] },
    {
        files: ["src/**/*.js"],
        languageOptions: { sourceType: "module", ecmaVersion: 2022, globals: nodeGlobals },
        rules: {
            eqeqeq: ["warn", "always"],
            "prefer-const": "warn",
            "no-var": "error",
            "no-debugger": "error",
            "no-duplicate-imports": "error",
            "no-constant-condition": "warn",
            "no-console": "off",
            "no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
        },
    },
];
