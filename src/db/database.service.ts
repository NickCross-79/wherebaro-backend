import * as mongoDB from "mongodb";
import * as dotenv from "dotenv";
import * as dns from 'dns';

// Configure DNS to use Google/Cloudflare DNS servers
dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);

export const collections: { 
  items?: mongoDB.Collection; 
  current?: mongoDB.Collection; 
  reviews?: mongoDB.Collection; 
  likes?: mongoDB.Collection;
  pushTokens?: mongoDB.Collection;
  testPushTokens?: mongoDB.Collection;
  unknownItems?: mongoDB.Collection;
  tempModImages?: mongoDB.Collection;
  votes?: mongoDB.Collection;
  psa?: mongoDB.Collection;
  /** Who has which item wishlisted, so wishlistCount can't drift. */
  wishlists?: mongoDB.Collection;
  /** Who reported which review, so one person counts once. */
  reviewReports?: mongoDB.Collection;
} = {}

export let db: mongoDB.Db;
let isConnected = false;

export async function connectToDatabase () {
    if (isConnected) return;

    dotenv.config();

    const uri = process.env.MONGODB_URI;

    if (!uri) {
        throw new Error("Error reading environment variable");
    }

    console.log('[DB] Connecting to MongoDB...');

    const client = new mongoDB.MongoClient(uri, {
    serverApi: {
        version: mongoDB.ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    }
    });

    await client.connect();
        
    db = client.db("wherebaro");
  
    const itemsCollection: mongoDB.Collection = db.collection("items");
    const currentCollection: mongoDB.Collection = db.collection("current");
    const reviewsCollection: mongoDB.Collection = db.collection("reviews");
    const likesCollection: mongoDB.Collection = db.collection("likes");
    const pushTokensCollection: mongoDB.Collection = db.collection("pushTokens");
    const testPushTokensCollection: mongoDB.Collection = db.collection("testPushTokens");
    const unknownItemsCollection: mongoDB.Collection = db.collection("unknownItems");
    const tempModImagesCollection: mongoDB.Collection = db.collection("tempModImages");
    const votesCollection: mongoDB.Collection = db.collection("votes");
    const psaCollection: mongoDB.Collection = db.collection("psa");

    collections.items = itemsCollection;
    collections.current = currentCollection;
    collections.reviews = reviewsCollection;
    collections.likes = likesCollection;
    collections.pushTokens = pushTokensCollection;
    collections.testPushTokens = testPushTokensCollection;
    collections.unknownItems = unknownItemsCollection;
    collections.tempModImages = tempModImagesCollection;
    collections.votes = votesCollection;
    collections.psa = psaCollection;
    collections.wishlists = db.collection("wishlists");
    collections.reviewReports = db.collection("reviewReports");

    await reviewsCollection.createIndex({ item_oid: 1, uid: 1 }, { unique: true });
    await likesCollection.createIndex({ item_oid: 1, uid: 1 }, { unique: true });
    await pushTokensCollection.createIndex({ token: 1 }, { unique: true });
    await pushTokensCollection.createIndex({ isActive: 1 });
    await testPushTokensCollection.createIndex({ token: 1 }, { unique: true });
    await testPushTokensCollection.createIndex({ isActive: 1 });

    await unknownItemsCollection.createIndex({ uniqueName: 1 }, { unique: true });
    await tempModImagesCollection.createIndex({ itemId: 1 }, { unique: true });
    await votesCollection.createIndex({ item_oid: 1, uid: 1 }, { unique: true });
    await collections.wishlists.createIndex({ item_oid: 1, uid: 1 }, { unique: true });
    await collections.reviewReports.createIndex({ review_oid: 1, uid: 1 }, { unique: true });

    isConnected = true;
    console.log(`[DB] Connected to database: ${db.databaseName} (collections: items, current, reviews, likes, pushTokens, testPushTokens, unknownItems, tempModImages, votes, psa, wishlists, reviewReports)`);
}