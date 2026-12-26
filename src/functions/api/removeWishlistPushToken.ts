import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { removeWishlistPushTokenJob, WishlistPushTokenPayload } from "../../jobs/wishlistPushTokens.job";
import { isObjectIdString, isOptionalString } from "../../utils/validation";

export async function removeWishlistPushToken(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    context.log(`Http function processed request for url "${request.url}"`);

    try {
        const body = await request.text();
        const payload: WishlistPushTokenPayload = JSON.parse(body);

        if (!isObjectIdString(payload.item_oid) || !isOptionalString(payload.pushToken) || !isOptionalString(payload.uid)) {
            return {
                status: 400,
                headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*"
                },
                body: JSON.stringify({ error: "Missing or invalid fields: item_oid, pushToken, uid" })
            };
        }

        await removeWishlistPushTokenJob(payload);

        return {
            status: 200,
            headers: {
                "Content-Type": "application/json",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type"
            },
            body: JSON.stringify({ message: "Push token removed from item wishlist" })
        };
    } catch (error) {
        context.error(`Error removing wishlist push token: ${error}`);
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        return {
            status: 500,
            headers: {
                "Content-Type": "application/json",
                "Access-Control-Allow-Origin": "*"
            },
            body: JSON.stringify({ error: "Failed to remove wishlist push token", details: errorMessage })
        };
    }
}

app.http('removeWishlistPushToken', {
    methods: ['POST', 'OPTIONS'],
    authLevel: 'anonymous',
    handler: removeWishlistPushToken
});
