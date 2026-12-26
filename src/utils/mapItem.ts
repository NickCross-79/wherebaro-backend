import Item from "../models/Item";
import { DATES_MISSING_FROM_WIKI, WIKI_IMAGE_FIXES } from "./itemMappings";

export interface RawBaroItemData {
    Name: string;
    Image: string;
    Link: string;
    CreditCost: number;
    DucatCost: number;
    Type: string;
    OfferingDates: string[];
    PcOfferingDates?: string[];
    ConsoleOfferingDates?: string[];
}

/**
 * Maps raw Baro Ki'Teer item data to Item model
 * Combines all platform offering dates into a single sorted array
 */
export function mapRawItemToBaroItem(rawData: any): Item {
    const offeringDates = Array.isArray(rawData?.OfferingDates) ? rawData.OfferingDates : [];
    const pcOfferingDates = Array.isArray(rawData?.PcOfferingDates) ? rawData.PcOfferingDates : [];
    const combinedOfferingDates = Array.from(
        new Set([...offeringDates, ...pcOfferingDates])
    ).sort();

    return new Item(
        rawData.Name,
        WIKI_IMAGE_FIXES[rawData.Image] ?? rawData.Image,
        "",
        rawData.Link,
        rawData.CreditCost,
        rawData.DucatCost,
        rawData.Type,
        combinedOfferingDates.length > 0
            ? combinedOfferingDates
            : DATES_MISSING_FROM_WIKI[rawData.Name?.toLowerCase()] ?? [],
        [], // Initial empty likes array
        [], // Initial empty reviews array
        undefined, // uniqueName
        [], // Initial empty wishlistPushTokens array
        0   // Initial wishlistCount
    );
}
