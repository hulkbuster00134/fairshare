# Configure receipt OCR

FairShare invokes the `tesseract` executable directly and uses `sharp` for image orientation, preprocessing, and item-name crops. PDF input also requires the Poppler `pdftoppm` command. JPG, JPEG, PNG, and PDF are accepted; PDFs are rasterized at 250 dpi for the first 10 pages. OCR starts after upload and opens an editable draft. Review each value and the original receipt before publishing.

The parser uses Tesseract TSV word positions and confidence scores to recognize item-table columns, including rows printed as `quantity rate amount` without `x` or `=` separators. For weak table extraction it retries with automatic page segmentation; item names are re-read from enlarged, normalized row crops. Low-confidence or incomplete rows are highlighted and must be reviewed before publication. Taxes, charges, and discounts remain separate bill rows and are included in integer-paise reconciliation only once.

## Windows

1. Install Tesseract for Windows using the installer linked from the [Tesseract installation guide](https://tesseract-ocr.github.io/tessdoc/Installation.html). The commonly used Windows build is maintained by UB Mannheim.
2. Confirm the English language data file exists, usually at `C:\Program Files\Tesseract-OCR\tessdata\eng.traineddata`.
3. Install Poppler for Windows and make its `Library\bin` directory available on `PATH` (or set `PDFTOPPM_CMD` to the full `pdftoppm.exe` path).
4. Configure and restart FairShare:

   ```powershell
   $env:TESSERACT_CMD = 'C:\Program Files\Tesseract-OCR\tesseract.exe'
   $env:TESSDATA_PREFIX = 'C:\Program Files\Tesseract-OCR\tessdata'
   $env:PDFTOPPM_CMD = 'pdftoppm'
   $env:TESSERACT_LANG = 'eng'
   npm start
   ```

   `TESSERACT_CMD` and `PDFTOPPM_CMD` may instead be installed on `PATH` and left at their defaults. The `TESSDATA_PREFIX` value should point to the directory containing `eng.traineddata`.

## Linux

On Debian or Ubuntu, install Tesseract, its English data, and Poppler:

```sh
sudo apt update
sudo apt install tesseract-ocr tesseract-ocr-eng poppler-utils
```

Run `tesseract --version`, `tesseract --list-langs`, and `pdftoppm -v` to confirm availability. Set `TESSERACT_CMD`, `TESSDATA_PREFIX`, `TESSERACT_LANG`, or `PDFTOPPM_CMD` if the service process cannot find the binaries or trained data. Restart FairShare after changing environment variables.

## Other languages and troubleshooting

Install the required Tesseract trained data, then set `TESSERACT_LANG` to its language code (or a `+` joined set, for example `eng+hin`). OCR returns explicit warnings when key fields or amounts are not recognized. `OCR unavailable` means the process could not start the configured OCR command; check the service account's `PATH`, executable permissions, trained data directory, and logs. OCR processing does not change a bill to published; an admin must verify and publish it.

Tesseract installation information: [official installation guide](https://tesseract-ocr.github.io/tessdoc/Installation.html) and [official downloads page](https://tesseract-ocr.github.io/tessdoc/Downloads.html).
