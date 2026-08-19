const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { cleanMetadataBatch, encodeMetadataCleanOutput } = require("../services/image");

async function createAnimatedGif() {
    const pixels = Buffer.concat([
        Buffer.alloc(2 * 2 * 4, 255),
        Buffer.alloc(2 * 2 * 4, 32),
    ]);
    return await sharp(pixels, { raw: { width: 2, height: 4, channels: 4, pageHeight: 2 } })
        .gif({ delay: [100, 200], loop: 0 })
        .toBuffer();
}

async function run() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ranpak-image-metadata-"));
    try {
        const inputDir = path.join(root, "input");
        const secondInputDir = path.join(root, "input-2");
        const outputDir = path.join(root, "output");
        await Promise.all([
            fs.mkdir(inputDir),
            fs.mkdir(secondInputDir),
            fs.mkdir(outputDir),
        ]);

        const metadataInput = await sharp({
            create: { width: 4, height: 2, channels: 3, background: "#ef4444" },
        })
            .jpeg()
            .withMetadata({ orientation: 6 })
            .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>')
            .toBuffer();

        const stripped = await encodeMetadataCleanOutput(metadataInput, ".jpg", false);
        const strippedMetadata = await sharp(stripped).metadata();
        assert.strictEqual(strippedMetadata.width, 2, "EXIF 方向应应用到像素宽度");
        assert.strictEqual(strippedMetadata.height, 4, "EXIF 方向应应用到像素高度");
        assert.strictEqual(strippedMetadata.orientation, undefined);
        assert.strictEqual(strippedMetadata.exif, undefined);
        assert.strictEqual(strippedMetadata.xmp, undefined);
        assert.strictEqual(strippedMetadata.iptc, undefined);
        assert.strictEqual(strippedMetadata.icc, undefined);

        const iccKept = await encodeMetadataCleanOutput(metadataInput, ".jpg", true);
        const keptMetadata = await sharp(iccKept).metadata();
        assert.ok(keptMetadata.icc?.length, "开启选项后应保留 ICC 配置");
        assert.strictEqual(keptMetadata.exif, undefined);
        assert.strictEqual(keptMetadata.xmp, undefined);

        const sourceFiles = [];
        for (const extension of ["jpg", "png", "webp", "tiff"]) {
            const sourcePath = path.join(inputDir, `sample.${extension}`);
            let pipeline = sharp({ create: { width: 3, height: 2, channels: 4, background: "#22c55e" } });
            if (extension === "jpg") pipeline = pipeline.jpeg().withMetadata({ orientation: 1 });
            else if (extension === "png") pipeline = pipeline.png();
            else if (extension === "webp") pipeline = pipeline.webp();
            else pipeline = pipeline.tiff();
            await pipeline.toFile(sourcePath);
            sourceFiles.push(sourcePath);
        }

        const gifPath = path.join(inputDir, "sample.gif");
        await fs.writeFile(gifPath, await createAnimatedGif());
        sourceFiles.push(gifPath);

        const firstBatch = await cleanMetadataBatch({
            file_paths: sourceFiles,
            output_dir: outputDir,
            keep_icc_profile: false,
        });
        assert.strictEqual(firstBatch.success, 5);
        assert.strictEqual(firstBatch.failed, 0);
        for (const result of firstBatch.results) {
            assert.strictEqual(result.success, true);
            assert.ok(result.original_size > 0);
            assert.ok(result.output_size > 0);
            assert.strictEqual(path.extname(result.output), path.extname(result.source).toLowerCase());
        }

        const cleanedGif = firstBatch.results.find((item) => item.source.endsWith(".gif"));
        const gifMetadata = await sharp(cleanedGif.output, { animated: true }).metadata();
        assert.strictEqual(gifMetadata.pages, 2, "动画 GIF 应保留全部帧");
        assert.deepStrictEqual(gifMetadata.delay, [100, 200]);

        const duplicateSource = path.join(secondInputDir, "sample.jpg");
        await fs.writeFile(duplicateSource, metadataInput);
        const secondBatch = await cleanMetadataBatch({
            file_paths: [sourceFiles[0], duplicateSource],
            output_dir: outputDir,
        });
        assert.strictEqual(secondBatch.success, 2);
        assert.ok(secondBatch.results[0].output.endsWith("sample-cleaned (1).jpg"));
        assert.ok(secondBatch.results[1].output.endsWith("sample-cleaned (2).jpg"));
        assert.notStrictEqual(secondBatch.results[0].output, secondBatch.results[1].output);

        const corruptedPath = path.join(inputDir, "corrupted.png");
        const unsupportedPath = path.join(inputDir, "unsupported.svg");
        await fs.writeFile(corruptedPath, "not an image");
        await fs.writeFile(unsupportedPath, "<svg/>");
        const failures = await cleanMetadataBatch({
            file_paths: [corruptedPath, unsupportedPath, sourceFiles[1]],
            output_dir: outputDir,
        });
        assert.strictEqual(failures.success, 1, "单个文件失败不应中断后续文件");
        assert.strictEqual(failures.failed, 2);

        const invalidOutput = await cleanMetadataBatch({
            file_paths: [sourceFiles[0], sourceFiles[1]],
            output_dir: path.join(root, "missing-output"),
        });
        assert.strictEqual(invalidOutput.success, 0);
        assert.strictEqual(invalidOutput.failed, 2);

        console.log("image metadata clean tests passed");
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
