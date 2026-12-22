/**
 * `catalog` - Zalo Shop: product catalogs and the products inside them.
 */

import { resolve } from "path";
import { getApi } from "../core/zalo-client.js";
import { success, error, info, output } from "../utils/output.js";
import { intOption } from "../utils/int-option.js";

/** Optional photo list goes in under the snake_case key zca-js expects, only when given. */
function withPhotos(fields, photos) {
    return photos ? { ...fields, product_photos: photos } : fields;
}

export function registerCatalogCommands(program) {
    const shop = program.command("catalog").description("Work with Zalo Shop catalogs and their products");

    /**
     * Wire one subcommand: `call(api, ...args)` does the Zalo request, `say(result, ...args)` prints the human
     * line (omit it to dump the raw result), and `failure` prefixes the error text.
     */
    const define = (spec, about, failure, call, say, extra) => {
        const cmd = shop.command(spec).description(about);
        if (extra) extra(cmd);
        cmd.action(async (...args) => {
            try {
                const result = await call(getApi(), ...args);
                output(result, program.opts().json, say && (() => say(result, ...args)));
            } catch (err) {
                error(`${failure}: ${err.message}`);
            }
        });
    };

    const paging = (size) => (cmd) =>
        cmd
            .option("-l, --limit <n>", "How many entries per page", intOption, size)
            .option("-p, --page <n>", "Which page, counted from 0", intOption, 0);

    const photoFlag = (cmd) => cmd.option("--photos <urls...>", "Image URLs for the product, five at most");

    define(
        "list",
        "Show the catalogs of this shop",
        "Get catalogs failed",
        (api, opts) => api.getCatalogList({ limit: opts.limit, page: opts.page }),
        null,
        paging(20),
    );

    define(
        "create <name>",
        "Open a new, empty catalog",
        "Create catalog failed",
        (api, name) => api.createCatalog(name),
        (_r, name) => success(`Catalog "${name}" created`),
    );

    define(
        "rename <catalogId> <name>",
        "Give a catalog a new name",
        "Rename catalog failed",
        (api, catalogId, name) => api.updateCatalog({ catalogId, catalogName: name }),
        (_r, _id, name) => success(`Catalog renamed to "${name}"`),
    );

    define(
        "delete <catalogId>",
        "Remove a catalog",
        "Delete catalog failed",
        (api, catalogId) => api.deleteCatalog(catalogId),
        (_r, catalogId) => success(`Catalog ${catalogId} deleted`),
    );

    define(
        "products <catalogId>",
        "Show the products of one catalog",
        "Get products failed",
        (api, catalogId, opts) => api.getProductCatalogList({ catalogId, limit: opts.limit, page: opts.page }),
        null,
        paging(100),
    );

    define(
        "add-product <catalogId> <name> <price> <description>",
        "Put a new product into a catalog",
        "Add product failed",
        (api, catalogId, name, price, description, opts) =>
            api.createProductCatalog(withPhotos({ catalogId, productName: name, price, description }, opts.photos)),
        (_r, _id, name) => success(`Product "${name}" added to catalog`),
        photoFlag,
    );

    define(
        "update-product <catalogId> <productId> <name> <price> <description>",
        "Overwrite the details of a product",
        "Update product failed",
        (api, catalogId, productId, name, price, description, opts) =>
            api.updateProductCatalog(
                withPhotos(
                    { catalogId, productId, productName: name, price, description, createTime: Date.now() },
                    opts.photos,
                ),
            ),
        (_r, _c, productId) => success(`Product ${productId} updated`),
        photoFlag,
    );

    define(
        "delete-product <catalogId> <productIds...>",
        "Remove one or more products from a catalog",
        "Delete product failed",
        (api, catalogId, productIds) => api.deleteProductCatalog({ catalogId, productIds }),
        (_r, _c, productIds) => success(`Deleted ${productIds.length} product(s)`),
    );

    define(
        "upload-photo <filePath>",
        "Send a product image to Zalo and get back the URL that add-product --photos takes",
        "Upload photo failed",
        (api, filePath) => api.uploadProductPhoto({ file: resolve(filePath) }),
        () => info("Photo uploaded. Use the URL with: catalog add-product --photos <url>"),
    );
}
