
from pathlib import Path
import pandas as pd

INPUT_FOLDER = Path(r"D:\gyaan_2_gain_backend\skills_data")
OUTPUT_FILE = INPUT_FOLDER / "Merged_Occupations.xlsx"

all_occupations = []

for file_path in INPUT_FOLDER.glob("*.xlsx"):
    if file_path.name == OUTPUT_FILE.name:
        continue

    try:
        excel = pd.ExcelFile(file_path)
        file_count = 0

        for sheet_name in excel.sheet_names:
            # Read without assuming the first row is the header
            raw = pd.read_excel(
                file_path,
                sheet_name=sheet_name,
                header=None
            )

            # Search the first 15 rows for the Occupation header
            header_row = None
            occupation_col = None

            for row_idx in range(min(15, len(raw))):
                for col_idx, value in enumerate(raw.iloc[row_idx]):
                    if (
                        pd.notna(value)
                        and str(value).strip().lower() == "occupation"
                    ):
                        header_row = row_idx
                        occupation_col = col_idx
                        break

                if header_row is not None:
                    break

            if header_row is None:
                continue

            # Extract values below the header
            occupations = (
                raw.iloc[header_row + 1:, occupation_col]
                .dropna()
                .astype(str)
                .str.strip()
            )

            occupations = occupations[occupations != ""]

            all_occupations.extend(occupations.tolist())
            file_count += len(occupations)

        if file_count:
            print(f"Processed: {file_path.name} ({file_count} occupations)")
        else:
            print(f"Occupation header not found: {file_path.name}")

    except Exception as error:
        print(f"Error processing {file_path.name}: {error}")

# Save only the Occupation column
result = pd.DataFrame({"Occupation": all_occupations})
result.to_excel(OUTPUT_FILE, index=False)

print("\nMerge completed!")
print(f"Total occupations: {len(result)}")
print(f"Output: {OUTPUT_FILE}")