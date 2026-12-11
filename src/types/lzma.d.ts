declare module "lzma" {
    /** Decompresses LZMA-alone data. The result is a string when it decodes as text. */
    export function decompress(
        data: Uint8Array | number[],
        onFinish: (result: string | number[] | null, error?: Error) => void
    ): void;
}
