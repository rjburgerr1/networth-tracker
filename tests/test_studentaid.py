"""Student loan import from StudentAid.gov's Download My Aid Data file.
The sample below is invented, in the format of the NSLDS file layout (Oct. 2022)."""

from app.services import studentaid


def loan(code, desc, award, loan_date, principal, interest, as_of, status="RP", status_desc="IN REPAYMENT",
         servicer="NELNET"):
    return f"""Loan Type Code:{code}
Loan Type Description:{desc}
Loan Award ID:{award}
Loan Attending School Name:EXAMPLE STATE UNIVERSITY
Loan Attending School OPEID:00100200
Loan Date:{loan_date}
Loan Amount:$5,500.00
Loan Disbursed Amount:$5,500.00
Loan Canceled Amount:$0.00
Loan Outstanding Principal Balance:{principal}
Loan Outstanding Principal Balance as of Date:{as_of}
Loan Outstanding Interest Balance:{interest}
Loan Outstanding Interest Balance as of Date:{as_of}
Loan Interest Rate:4.53%
Current Loan Status:{status}
Current Loan Status Description:{status_desc}
Loan Status:{status}
Loan Status Description:{status_desc}
Loan Status Effective Date:06/01/2020
Loan Disbursement Date:08/20/2019
Loan Disbursement Amount:$5,500.00
Loan Contact Type:Current ED Servicer
Loan Contact Name:{servicer}
Loan Contact Phone Number:888-555-0100
Most Relevant:Y
"""


def aid_file(loans, total_p="$9,000.00", total_i="$250.00"):
    return f"""File Source:Download My Aid Data
File Request Date:2026-12-01-10.15.00.000
Student First Name:TEST
Student Last Name:PERSON
Student Street Address 1:1 MAIN ST
Student Total All Loans Outstanding Principal:{total_p}
Student Total All Loans Outstanding Interest:{total_i}
Type Code:D1
Type Description:DIRECT STAFFORD SUBSIDIZED
Total <D1> Outstanding Principal:$4,000.00
Total <D1> Outstanding Interest:$100.00
{"".join(loans)}Grant Type Code:PG
Grant Type Code Description:FEDERAL PELL GRANT
Grant Contact Name:SOMEONE ELSE
"""


SUB = loan("D1", "DIRECT STAFFORD SUBSIDIZED", "*****1234S19G00001001", "08/15/2019", "$4,000.00", "$100.00", "11/28/2026")
UNSUB = loan("D2", "DIRECT STAFFORD UNSUBSIDIZED", "*****1234S19G00002001", "08/15/2019", "$5,000.00", "$150.00", "11/28/2026",
             servicer="NELNET")
PAID = loan("D1", "DIRECT STAFFORD SUBSIDIZED", "*****1234S17G00003001", "08/15/2017", "$0.00", "$0.00", "11/28/2026",
            status="PF", status_desc="PAID IN FULL")
FILE = aid_file([SUB, UNSUB, PAID])


def test_parse_reads_loans_and_totals():
    aid = studentaid.parse(FILE)
    assert len(aid.loans) == 3
    sub = aid.loans[0]
    assert sub.description == "DIRECT STAFFORD SUBSIDIZED"
    assert str(sub.balance) == "4100.00"
    assert sub.servicer == "NELNET"  # not overwritten by the grant's contact
    assert sub.status == "RP"
    assert str(aid.total) == "9250.00"
    assert str(aid.as_of) == "2026-11-28"


def test_award_id_is_never_kept():
    aid = studentaid.parse(FILE)
    for l in aid.loans:
        assert "1234S19" not in l.key and "1234" not in l.label
    assert aid.loans[0].key != aid.loans[1].key


def test_quoted_sample_style_also_parses():
    quoted = "\n".join(f'"{line}",' for line in FILE.splitlines())
    assert str(studentaid.parse(quoted).total) == "9250.00"


def test_rejects_other_files(client):
    r = client.post("/api/import/studentaid", json={"text": "hello,world\n1,2"})
    assert r.status_code == 422
    assert "My Aid Data" in r.json()["detail"]


def networth(client):
    return client.get("/api/networth").json()


def test_preview_saves_nothing(client):
    r = client.post("/api/import/studentaid", json={"text": FILE})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["applied"] is False and body["total"] == 9250
    assert [i["action"] for i in body["items"]] == ["create"]
    assert client.get("/api/accounts").json() == []


def test_import_total(client):
    r = client.post("/api/import/studentaid", json={"text": FILE, "apply": True})
    assert r.status_code == 200, r.text
    accounts = client.get("/api/accounts").json()
    assert len(accounts) == 1
    a = accounts[0]
    assert a["type"] == "loan" and a["kind"] == "liability" and a["balance"] == 9250
    assert networth(client)["liabilities"] == 9250

    again = client.post("/api/import/studentaid", json={"text": FILE, "apply": True}).json()
    assert [i["action"] for i in again["items"]] == ["unchanged"]
    assert len(client.get(f"/api/accounts/{a['id']}/balances").json()) == 1


def test_import_per_loan_skips_paid_off_and_updates_next_time(client):
    r = client.post("/api/import/studentaid", json={"text": FILE, "mode": "per_loan", "apply": True}).json()
    assert [i["action"] for i in r["items"]] == ["create", "create", "skip"]
    accounts = client.get("/api/accounts").json()
    assert sorted(a["balance"] for a in accounts) == [4100, 5150]
    assert networth(client)["liabilities"] == 9250

    lower = loan("D1", "DIRECT STAFFORD SUBSIDIZED", "*****1234S19G00001001", "08/15/2019", "$3,800.00", "$90.00", "12/28/2026")
    r = client.post("/api/import/studentaid",
                    json={"text": aid_file([lower, UNSUB, PAID]), "mode": "per_loan", "apply": True}).json()
    assert [i["action"] for i in r["items"]] == ["update", "unchanged", "skip"]
    assert networth(client)["liabilities"] == 3890 + 5150
    assert len(client.get("/api/accounts").json()) == 2


def test_switching_mode_archives_the_other_so_nothing_is_double_counted(client):
    client.post("/api/import/studentaid", json={"text": FILE, "mode": "per_loan", "apply": True})
    r = client.post("/api/import/studentaid", json={"text": FILE, "mode": "total", "apply": True}).json()
    assert len(r["archived"]) == 2
    assert networth(client)["liabilities"] == 9250
    assert len(client.get("/api/accounts").json()) == 1


def test_renamed_account_keeps_updating(client):
    client.post("/api/import/studentaid", json={"text": FILE, "apply": True})
    a = client.get("/api/accounts").json()[0]
    client.patch(f"/api/accounts/{a['id']}", json={"name": "Fed loans"})
    r = client.post("/api/import/studentaid", json={"text": FILE}).json()
    assert r["items"][0]["name"] == "Fed loans" and r["items"][0]["action"] == "unchanged"
