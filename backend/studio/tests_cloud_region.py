from django.test import SimpleTestCase
from PIL import Image, ImageDraw, ImageChops
from .cloud_region import composite


class CloudRegionTests(SimpleTestCase):
    def test_edge_discontinuity_colour_and_no_edit_restore_exact_base(self):
        base=Image.new("RGB",(120,140),(90,100,110))
        box=(10,20,110,120)
        patch=base.crop(box)
        damaged=patch.copy()
        ImageDraw.Draw(damaged).rectangle((0,0,99,99),outline="white",width=4)
        for candidate,reason in ((damaged,"edge"),(Image.new("RGB",(100,100),(150,80,75)),"colour"),
                                 (patch,"unchanged")):
            canvas=base.copy()
            report=composite(canvas,box,candidate)
            self.assertEqual(report["reason"],reason)
            self.assertTrue(report["fallback"])
            self.assertIsNone(ImageChops.difference(base,canvas).getbbox())

    def test_shifted_subject_is_rejected_even_at_correct_ratio(self):
        image=Image.new("RGB",(100,100),"#777777")
        ImageDraw.Draw(image).polygon([(10,15),(44,78),(65,28)],fill="#bbbbbb")
        original=image.copy()
        shifted=ImageChops.offset(image,13,10)
        result=composite(image,(0,0,100,100),shifted)
        self.assertEqual(result["reason"],"structure")
        self.assertIsNone(ImageChops.difference(original,image).getbbox())
